-- Reporte semanal: usos del mes desglosados por canal (agentuse.channel), para
-- pintar la barra de créditos con un color por canal, igual que los gráficos de
-- uso del dashboard. Mismo rango y mismos filtros que 'uses' (la suma de
-- by_channel es igual a uses). Canal null → 'other'.

do $$
declare
  def text := pg_get_functiondef('public.weekly_report_metrics(integer,timestamptz,timestamptz)'::regprocedure);
  old_snippet text := E'''billable_inboxes'', public.client_included_inboxes(p_client_id)\n  )';
  new_snippet text := E'''billable_inboxes'', public.client_included_inboxes(p_client_id),\n'
    || E'    ''by_channel'', coalesce((\n'
    || E'      select jsonb_agg(jsonb_build_object(''channel'', ch, ''uses'', n) order by n desc, ch)\n'
    || E'      from (\n'
    || E'        select coalesce(nullif(au.channel, ''''), ''other'') as ch, count(*) as n\n'
    || E'        from public.agentuse au\n'
    || E'        join public.agent a on a.agent_id = au.agent_id\n'
    || E'        join public.project pr on pr.project_id = a.project_id\n'
    || E'        where pr.client_id = p_client_id\n'
    || E'          and au.created_at >= (select ts from month_start)\n'
    || E'          and au.created_at < p_to\n'
    || E'        group by 1\n'
    || E'      ) x\n'
    || E'    ), ''[]''::jsonb)\n'
    || E'  )';
begin
  if position(old_snippet in def) = 0 then
    raise exception 'weekly_report_metrics no tiene el bloque usage esperado';
  end if;
  execute replace(def, old_snippet, new_snippet);
end $$;
