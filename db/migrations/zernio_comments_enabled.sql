-- Responder comentarios es opcional y por canal (Instagram / Facebook vía Zernio).
-- Apagado por defecto: la respuesta pública la ve todo el mundo, así que la prende
-- el cliente a conciencia. Apagado, los comentarios se guardan en zernio_comments
-- (status 'skipped') pero no se responden ni aparecen en la bandeja.

alter table public.unipile_inboxes
  add column if not exists comments_enabled boolean not null default false;

comment on column public.unipile_inboxes.comments_enabled is
  'Solo source=zernio, Instagram/Messenger. true = el Buddy del canal responde los comentarios nuevos (privado + pública corta).';
