-- Canal Zernio ("WhatsApp Oficial"). Ver docs/zernio-canal-plan.md.
--
-- Igual que MercadoLibre, entra como una fila más de `unipile_inboxes`
-- (source='zernio') para heredar sin cambios la facturación por usos, el corte de
-- ciclo de vida, la bandeja y el envío saliente.
--
--   unipile_inboxes.account_id = el accountId de Zernio. El UNIQUE
--   (client_id, account_id) que ya existe da idempotencia al reconectar.
--   unipile_chats.chat_id      = 'zn:' || conversationId de Zernio.

-- 1. Habilitar el source ------------------------------------------------------

alter table public.unipile_inboxes
  drop constraint if exists unipile_inboxes_source_check;

alter table public.unipile_inboxes
  add constraint unipile_inboxes_source_check
  check (source in ('unipile', 'evolution', 'mercadolibre', 'zernio'));

-- 2. Profiles de Zernio por cliente -------------------------------------------
--
-- Zernio agrupa cuentas en "profiles" y permite UN solo WhatsApp por profile
-- (error one_whatsapp_per_profile). Un cliente con dos números necesita dos
-- profiles, por eso es una tabla y no una columna en `client`.
--
-- También es la prueba de pertenencia en el callback: el profileId que vuelve en
-- el redirect tiene que ser de este cliente, si no cualquiera con un state válido
-- podría colgarse de una cuenta ajena.

create table if not exists public.zernio_profiles (
  profile_id  text        primary key,
  client_id   integer     not null references public.client(client_id) on delete cascade,
  created_at  timestamptz not null default now()
);

create index if not exists zernio_profiles_client_id_idx
  on public.zernio_profiles (client_id);

-- Sin policies: solo la service role key (backend-js) la lee.
alter table public.zernio_profiles enable row level security;
