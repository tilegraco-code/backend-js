-- Suscripción sin email: el checkout sale de un preapproval_plan de MercadoPago creado
-- para ese cliente, así puede pagar cualquier cuenta de MP. Mientras no paga hay plan y
-- no hay suscripción (mp_preapproval_id null); al autorizar se vincula por este id.
-- Aditiva: las filas existentes quedan en null y siguen funcionando igual.
-- APLICAR ANTES de deployar dashboard-tilegra.
alter table public.client_billing add column if not exists mp_plan_id text;

create unique index if not exists client_billing_mp_plan_id_key
  on public.client_billing (mp_plan_id) where mp_plan_id is not null;
