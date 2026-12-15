-- Rutinas por Buddy: "cuando pase esto, seguí estos pasos". Ver docs/rutinas-plan.md.
--
-- Fase 1: solo datos. Nada lee estas tablas todavía para atender: un Buddy sin rutinas (todos,
-- al aplicar esto) se comporta exactamente igual. Las Tareas (agent_tasks) no se tocan.

-- 1. Rutinas ------------------------------------------------------------------

create table if not exists public.agent_routines (
  id          bigint      generated always as identity primary key,
  agent_id    integer     not null references public.agent(agent_id) on delete cascade,
  client_id   integer     not null references public.client(client_id) on delete cascade,
  name        text        not null check (char_length(name) between 1 and 80),
  -- "Cuando el cliente pide una cotización". Se evalúa por contexto (LLM), no por palabras.
  trigger     text        not null check (char_length(trigger) between 1 and 500),
  -- { nodes, edges }. Se valida con routineDefinitionSchema + validateRoutine
  -- (backend-js/src/schemas/routine.ts y src/services/routine-validator.ts).
  definition  jsonb       not null,
  enabled     boolean     not null default true,
  sort_order  smallint    not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- El copiloto y el dueño se refieren a una rutina por su nombre: no puede haber dos iguales en
-- el mismo Buddy.
create unique index if not exists agent_routines_agent_name_uq
  on public.agent_routines (agent_id, lower(name));

create index if not exists agent_routines_agent_idx
  on public.agent_routines (agent_id, sort_order);

-- 2. Rutina en curso por chat -------------------------------------------------

create table if not exists public.chat_routine_runs (
  id            bigint      generated always as identity primary key,
  client_id     integer     not null references public.client(client_id) on delete cascade,
  -- El Buddy que la corre. Detrás de un Coordinador es la RAMA, no el Coordinador.
  agent_id      integer     not null references public.agent(agent_id) on delete cascade,
  chat_id       text        not null,
  -- Null si borraron la rutina después: el run conserva su copia en `definition`.
  routine_id    bigint      references public.agent_routines(id) on delete set null,
  routine_name  text        not null,
  -- Copia de la definición al arrancar: editar la rutina no rompe un run a medias
  -- (current_key podría dejar de existir).
  definition    jsonb       not null,
  current_key   text        not null,
  vars          jsonb       not null default '{}',
  status        text        not null default 'running'
                check (status in ('running', 'waiting_user', 'paused', 'done', 'cancelled', 'handed_off', 'expired')),
  started_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  ended_at      timestamptz
);

comment on column public.chat_routine_runs.status is
  'running: ejecutando pasos. waiting_user: espera un dato del cliente. paused: el cliente preguntó otra cosa y se le preguntó si cancelar o seguir. done/cancelled/handed_off/expired: terminada.';

-- Una sola rutina activa por chat: así el Coordinador sabe a qué rama volver.
create unique index if not exists chat_routine_runs_one_active_per_chat
  on public.chat_routine_runs (chat_id)
  where status in ('running', 'waiting_user', 'paused');

create index if not exists chat_routine_runs_client_idx
  on public.chat_routine_runs (client_id, started_at desc);

-- 3. Pasos ejecutados (trazabilidad) -------------------------------------------

create table if not exists public.chat_routine_steps (
  id          bigint      generated always as identity primary key,
  run_id      bigint      not null references public.chat_routine_runs(id) on delete cascade,
  client_id   integer     not null references public.client(client_id) on delete cascade,
  node_key    text        not null,
  kind        text        not null,
  input       jsonb,
  output      jsonb,
  -- Qué se decidió en el paso: la rama tomada, "falta: producto", "delegó", etc.
  decision    text,
  created_at  timestamptz not null default now()
);

create index if not exists chat_routine_steps_run_idx
  on public.chat_routine_steps (run_id, id);

-- 4. RLS ----------------------------------------------------------------------
--
-- Sin políticas: lee y escribe solo la service role key. El dashboard pasa por backend-js.

alter table public.agent_routines     enable row level security;
alter table public.chat_routine_runs  enable row level security;
alter table public.chat_routine_steps enable row level security;
