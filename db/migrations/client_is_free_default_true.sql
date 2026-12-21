-- Los clientes nuevos arrancan con documentos libres (sin límite de páginas ni cobro por documento).
-- No afecta la suscripción. Se puede apagar por cliente con el switch "Libre" de org-settings.
-- Aplicada en producción el 2026-12-11.
alter table public.client alter column is_free set default true;
