-- Créditos incluidos: TODOS los inboxes incluyen 1750 (también WEB y MercadoLibre).
--
-- Antes: allowance = inboxes de unipile_inboxes con provider != 'WEB', contados el
-- día que corre el cron. Fallaba en tres casos reales:
--   · MercadoLibre no vive en unipile_inboxes (mercadolibre_settings) → Chipotek,
--     que paga 1 inbox, quedó con 0 incluidos y se le cobraron los 224 usos de nov.
--   · Un inbox desconectado/migrado justo el día 1 → Mundo Mayorista pagó 441 usos
--     de oct como excedente.
--   · La web no sumaba aunque el cliente la pague (Delirante paga 2, contaba 1).
--
-- Ahora: inboxes = max(client.inbox_quota, inboxes conectados no suspendidos).
-- inbox_quota es lo que el cliente paga; los conectados cubren a quien todavía
-- no tiene quota (trial) o tiene más conectados que los que paga.

create or replace function public.client_included_inboxes(p_client_id integer)
returns integer
language sql stable security invoker set search_path = '' as $$
  select greatest(
    coalesce((select c.inbox_quota from public.client c where c.client_id = p_client_id), 0),
    (select count(*)::integer from public.unipile_inboxes i
      where i.client_id = p_client_id and i.suspended is not true)
  )
$$;

revoke all on function public.client_included_inboxes(integer) from public, anon, authenticated;

-- Misma firma que antes (la consume usage-billing.service.ts).
create or replace function public.client_inbox_allowance()
returns table(client_id integer, inbox_count bigint)
language sql stable security invoker set search_path = '' as $$
  select c.client_id, public.client_included_inboxes(c.client_id)::bigint
  from public.client c
$$;

-- El reporte semanal muestra el mismo tope que el cobro.
do $$
declare
  def text := pg_get_functiondef('public.weekly_report_metrics(integer,timestamptz,timestamptz)'::regprocedure);
  old_snippet text := E'''billable_inboxes'', (\n      select count(*) from public.unipile_inboxes i\n      where i.client_id = p_client_id and i.provider is distinct from ''WEB''\n    )';
  new_snippet text := E'''billable_inboxes'', public.client_included_inboxes(p_client_id)';
begin
  if position(old_snippet in def) = 0 then
    raise exception 'weekly_report_metrics no tiene el conteo esperado de billable_inboxes';
  end if;
  execute replace(def, old_snippet, new_snippet);
end $$;
