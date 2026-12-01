-- Reporte semanal por email a los owner/admin de cada org.
-- Ver docs/reporte-semanal-plan.md.
--
-- 1. user.weekly_report_opt_out: baja por usuario (link en el mail).
-- 2. weekly_reports: un registro por (cliente, semana). Sirve de candado para no
--    mandar dos veces el mismo reporte (reinicio del server, corrida manual) y
--    deja el historial con las métricas que se enviaron.
-- 3. weekly_report_metrics(): todas las métricas de un cliente en un rango, en
--    una sola llamada. Todo determinista: conteos sobre tablas, sin LLM.

alter table public."user"
  add column if not exists weekly_report_opt_out boolean not null default false;

create table if not exists public.weekly_reports (
  id          bigint generated always as identity primary key,
  client_id   integer not null,
  week_start  date    not null,               -- lunes (hora Argentina) en que arranca la semana reportada
  status      text    not null default 'sending', -- 'sending' | 'sent' | 'failed' | 'skipped'
  skip_reason text,                            -- 'no_activity' | 'no_recipients'
  recipients  text[]  not null default '{}',  -- a quién se envió efectivamente
  metrics     jsonb,
  error       text,
  sent_at     timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint weekly_reports_client_week_uniq unique (client_id, week_start)
);

-- Solo service_role (cron del backend). Sin políticas: nadie más lee ni escribe.
alter table public.weekly_reports enable row level security;

-- Índices que necesitan las métricas: hoy unipile_messages y agentuse solo
-- tienen índice por client_id / agent_id sueltos, y se filtra por rango de fecha.
create index if not exists unipile_messages_client_created_idx
  on public.unipile_messages (client_id, created_at);
create index if not exists agentuse_client_created_idx
  on public.agentuse (client_id, created_at);
create index if not exists agent_learnings_client_type_created_idx
  on public.agent_learnings (client_id, type, created_at);
create index if not exists zernio_comments_client_commented_idx
  on public.zernio_comments (client_id, commented_at);

-- Métricas de un cliente en [p_from, p_to).
--
-- Definiciones (las mismas que explica el mail):
--   conversación      = chat con al menos un mensaje ENTRANTE en el rango
--   contacto nuevo    = chat creado en el rango que además recibió un mensaje en el rango
--   respuesta         = fila de agentuse (turno del Buddy) fuera de 'test' y 'document_review'
--   derivación        = agent_learnings type='escalation' creado en el rango (1 por chat:
--                       la fila es única por agent+chat, una 2.ª derivación del mismo chat no suma)
--   esperando humano  = foto al cierre: chat en state='human', abierto, cuyo último
--                       mensaje es entrante, con actividad en los últimos 14 días
--   uso del mes       = agentuse del mes calendario (hora AR) hasta p_to, mismo conteo que el cobro
--
-- Los chats de prueba (provider='TEST') no cuentan.
--
-- Por canal NO se cuentan respuestas del Buddy: agentuse.channel no es confiable para eso
-- (la ruta de Unipile registra todo como 'whatsapp', incluso Instagram). Las respuestas
-- se reportan por Buddy (agent_id) y en el total.
create or replace function public.weekly_report_metrics(
  p_client_id integer,
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language sql
stable
set search_path to ''
as $$
with
chats as (
  select c.chat_id, c.provider, c.workflow_id, c.created_at
  from public.unipile_chats c
  where c.client_id = p_client_id
    and c.provider is distinct from 'TEST'
),
incoming as (
  select m.chat_id, count(*)::int as n
  from public.unipile_messages m
  where m.client_id = p_client_id
    and m.direction = 'incoming'
    and m.created_at >= p_from and m.created_at < p_to
  group by m.chat_id
),
active as (
  select ch.chat_id, ch.provider, ch.workflow_id, i.n
  from incoming i
  join chats ch on ch.chat_id = i.chat_id
),
-- Solo los chats nuevos que además recibieron un mensaje: MercadoLibre abre un chat por
-- cada venta aunque el comprador nunca escriba, y eso no es un contacto.
new_chats as (
  select a.chat_id, a.provider, a.workflow_id
  from active a
  join chats ch on ch.chat_id = a.chat_id
  where ch.created_at >= p_from and ch.created_at < p_to
),
uses as (
  select au.agent_id, au.channel
  from public.agentuse au
  where au.client_id = p_client_id
    and au.created_at >= p_from and au.created_at < p_to
    and au.channel is distinct from 'test'
    and au.channel is distinct from 'document_review'
),
esc as (
  -- join con chats: deja afuera las derivaciones de chats de prueba.
  select l.agent_id, ch.chat_id, ch.provider
  from public.agent_learnings l
  join chats ch on ch.chat_id = l.ref
  where l.client_id = p_client_id
    and l.type = 'escalation'
    and l.created_at >= p_from and l.created_at < p_to
),
cases_opened as (
  select cc.agent_id, cc.case_type
  from public.chat_cases cc
  where cc.client_id = p_client_id
    and cc.opened_at >= p_from and cc.opened_at < p_to
),
cases_completed as (
  select cc.agent_id
  from public.chat_cases cc
  where cc.client_id = p_client_id
    and cc.completed_at >= p_from and cc.completed_at < p_to
),
mlq as (
  select q.workflow_id, q.status, q.answered_by, q.answered_at
  from public.mercadolibre_questions q
  where q.client_id = p_client_id
    and q.asked_at >= p_from and q.asked_at < p_to
),
comments as (
  select zc.platform, zc.status
  from public.zernio_comments zc
  where zc.client_id = p_client_id
    and zc.commented_at >= p_from and zc.commented_at < p_to
),
buddies as (
  select w.id, w.name, w.agent_id, w.active
  from public.workflow w
  where w.client_id = p_client_id
),
-- Mes (hora Argentina) al que pertenece el último instante del rango. El cobro corta
-- por mes UTC: la diferencia son 3 h al borde del mes, despreciable para un resumen.
month_start as (
  select date_trunc('month', (p_to - interval '1 second') at time zone 'America/Argentina/Buenos_Aires')
           at time zone 'America/Argentina/Buenos_Aires' as ts
)
select jsonb_build_object(
  'totals', jsonb_build_object(
    'conversations',     (select count(*) from active),
    'new_contacts',      (select count(*) from new_chats),
    'incoming_messages', (select coalesce(sum(n), 0) from active),
    'buddy_replies',     (select count(*) from uses),
    'escalations',       (select count(*) from esc),
    'cases_opened',      (select count(*) from cases_opened),
    'cases_completed',   (select count(*) from cases_completed)
  ),

  -- ¿Algún Buddy de la org tiene casos habilitados? Si no, el mail no muestra casos.
  'cases_enabled', exists (
    select 1
    from buddies w
    join public.agent_case_settings s on s.agent_id = w.agent_id
    where s.enabled
  ),

  'buddies', coalesce((
    select jsonb_agg(b order by (b->>'conversations')::int desc, b->>'name')
    from (
      select jsonb_build_object(
        'workflow_id',     w.id,
        'name',            coalesce(nullif(trim(w.name), ''), 'Buddy #' || w.id),
        'conversations',   (select count(*) from active a where a.workflow_id = w.id),
        'new_contacts',    (select count(*) from new_chats n where n.workflow_id = w.id),
        'buddy_replies',   (select count(*) from uses u where u.agent_id = w.agent_id),
        'escalations',     (select count(*) from esc e where e.agent_id = w.agent_id),
        'cases_opened',    (select count(*) from cases_opened co where co.agent_id = w.agent_id),
        'cases_completed', (select count(*) from cases_completed cc where cc.agent_id = w.agent_id),
        'cases_by_type', coalesce((
          select jsonb_agg(jsonb_build_object('label', t.label, 'count', t.n) order by t.n desc, t.label)
          from (
            select coalesce(ct.label, co.case_type) as label, count(*)::int as n
            from cases_opened co
            left join public.agent_case_types ct
              on ct.agent_id = co.agent_id and ct.key = co.case_type
            where co.agent_id = w.agent_id
            group by 1
          ) t
        ), '[]'::jsonb),
        'ml_questions_answered', (
          select count(*) from mlq q where q.workflow_id = w.id and q.answered_by = 'ai'
        )
      ) as b
      from buddies w
    ) x
    -- Solo los Buddies que hicieron algo en la semana.
    where (b->>'conversations')::int + (b->>'buddy_replies')::int + (b->>'escalations')::int
        + (b->>'cases_opened')::int + (b->>'ml_questions_answered')::int > 0
  ), '[]'::jsonb),

  'channels', coalesce((
    select jsonb_agg(ch order by (ch->>'conversations')::int desc, ch->>'provider')
    from (
      select jsonb_build_object(
        'provider',          p.provider,
        'conversations',     (select count(*) from active a where a.provider = p.provider),
        'new_contacts',      (select count(*) from new_chats n where n.provider = p.provider),
        'incoming_messages', (select coalesce(sum(a.n), 0) from active a where a.provider = p.provider),
        'escalations',       (select count(*) from esc e where e.provider = p.provider)
      ) as ch
      from (select distinct provider from active) p
      where p.provider is not null
    ) x
  ), '[]'::jsonb),

  'ml_questions', jsonb_build_object(
    'received',        (select count(*) from mlq),
    'answered_ai',     (select count(*) from mlq where answered_by = 'ai'),
    'answered_seller', (select count(*) from mlq where answered_by = 'seller'),
    'needs_human',     (select count(*) from mlq where status = 'needs_human' and answered_at is null)
  ),

  'comments', coalesce((
    select jsonb_agg(jsonb_build_object(
      'platform',    platform,
      'received',    received,
      'replied',     replied,
      'needs_human', needs_human
    ) order by received desc, platform)
    from (
      select platform,
             count(*)::int as received,
             count(*) filter (where status = 'replied')::int as replied,
             count(*) filter (where status = 'needs_human')::int as needs_human
      from comments
      group by platform
    ) t
  ), '[]'::jsonb),

  -- Fotos al cierre del rango (no dependen de p_from).
  'pending', jsonb_build_object(
    'human_chats', (
      select count(*)
      from public.unipile_chats c
      where c.client_id = p_client_id
        and c.provider is distinct from 'TEST'
        and c.state = 'human'
        and c.status = 'open'
        and c.last_message_at >= p_to - interval '14 days'
        and (
          select m.direction from public.unipile_messages m
          where m.chat_id = c.chat_id
          order by m.created_at desc
          limit 1
        ) = 'incoming'
    ),
    'ml_questions', (
      select count(*)
      from public.mercadolibre_questions q
      where q.client_id = p_client_id
        and q.status = 'needs_human'
        and q.answered_at is null
        and q.asked_at >= p_to - interval '14 days'
    )
  ),

  'inboxes', coalesce((
    select jsonb_agg(jsonb_build_object(
      'name',           i.display_name,
      'provider',       i.provider,
      'source',         i.source,
      'status',         i.status,
      'account_status', i.account_status,
      'suspended',      coalesce(i.suspended, false)
    ) order by i.provider, i.display_name)
    from public.unipile_inboxes i
    where i.client_id = p_client_id
  ), '[]'::jsonb),

  -- Mismo conteo que el cobro por uso (usage_counts_in_range / client_inbox_allowance).
  -- 'month_start' sale como timestamptz; el mes se lee en hora AR.
  'usage', jsonb_build_object(
    'month_start', (select ts from month_start),
    'uses', (
      select count(*)
      from public.agentuse au
      join public.agent a on a.agent_id = au.agent_id
      join public.project pr on pr.project_id = a.project_id
      where pr.client_id = p_client_id
        and au.created_at >= (select ts from month_start)
        and au.created_at < p_to
    ),
    'billable_inboxes', (
      select count(*) from public.unipile_inboxes i
      where i.client_id = p_client_id and i.provider is distinct from 'WEB'
    )
  )
);
$$;

revoke all on function public.weekly_report_metrics(integer, timestamptz, timestamptz) from public, anon, authenticated;
