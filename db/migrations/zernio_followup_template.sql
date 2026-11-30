-- Template de WhatsApp para el seguimiento automático de un canal de Zernio.
-- Ver docs/zernio-canal-plan.md (fase de templates).
--
-- El seguimiento sale a las +24 h de inactividad, cuando Meta ya solo acepta
-- templates aprobados. Los templates en sí viven en Meta (se listan en vivo vía
-- Zernio); acá solo se guarda cuál usar. En null, los chats del canal no reciben
-- seguimiento.

alter table public.unipile_inboxes
  add column if not exists followup_template jsonb;

comment on column public.unipile_inboxes.followup_template is
  'Solo source=zernio. {"name": "...", "language": "es_AR"} de un template APROBADO con 0 o 1 variable en el cuerpo ({{1}} = nombre del contacto). Null = sin seguimiento.';
