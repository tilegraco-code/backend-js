-- "Escribiendo…" mientras el Buddy prepara la respuesta, configurable por canal.
-- Lo usan WhatsApp Oficial, Instagram y Messenger (vía Zernio). El snippet web tiene
-- su propia columna (web_snippets.typing_indicator).
--
-- NULL = default del canal: apagado en WhatsApp (mandar "escribiendo…" marca el mensaje
-- como leído, el tilde azul aparece antes de la respuesta) y prendido en Instagram/Messenger.

alter table public.unipile_inboxes
  add column if not exists typing_indicator boolean;

comment on column public.unipile_inboxes.typing_indicator is
  'Mostrar "escribiendo…" mientras el Buddy prepara la respuesta (Zernio: WhatsApp, Instagram, Messenger). NULL = default del canal: apagado en WhatsApp, prendido en Instagram/Messenger.';
