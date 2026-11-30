-- Comentarios de Instagram / Facebook vía Zernio. Ver docs/zernio-canal-plan.md.
--
-- Por cada comentario nuevo (top-level, de otra persona) el Buddy del canal redacta una
-- respuesta que sale por PRIVADO (private reply de Meta: una por comentario, dentro de
-- 7 días) y se publica una respuesta PÚBLICA corta avisando que se le escribió.
--
-- No es un chat: la bandeja muestra la conversación de DM que se abre con la respuesta
-- privada (dm_chat_id). Si el Buddy no puede responder, el comentario aparece en la
-- bandeja como chat 'zc:{comment_id}' para que lo conteste una persona.

create table if not exists public.zernio_comments (
  comment_id               text        primary key,
  client_id                integer     not null references public.client(client_id) on delete cascade,
  account_id               text        not null,
  platform                 text        not null,
  platform_post_id         text        not null,
  post_permalink           text,
  post_content             text,
  author_id                text,
  author_username          text,
  author_name              text,
  text                     text        not null,
  commented_at             timestamptz not null default now(),
  status                   text        not null default 'pending',
  private_reply            text,
  private_reply_message_id text,
  public_reply             text,
  public_reply_id          text,
  dm_chat_id               text,
  error                    text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

alter table public.zernio_comments
  drop constraint if exists zernio_comments_status_check;

alter table public.zernio_comments
  add constraint zernio_comments_status_check
  check (status in ('pending', 'replied', 'needs_human', 'failed', 'skipped'));

create index if not exists zernio_comments_client_id_idx on public.zernio_comments (client_id);
create index if not exists zernio_comments_private_reply_idx on public.zernio_comments (private_reply_message_id);
create index if not exists zernio_comments_dm_chat_idx on public.zernio_comments (dm_chat_id);

comment on column public.zernio_comments.status is
  'pending = en proceso; replied = salió la respuesta privada; needs_human = el Buddy no respondió (queda en la bandeja como chat zc:); failed = Meta rechazó la respuesta; skipped = no se responde (canal sin Buddy, suspendido, etc.).';
comment on column public.zernio_comments.private_reply_message_id is
  'messageId que devuelve Zernio al mandar la respuesta privada. Con él se reconoce el message.sent que trae el conversationId del DM y se vincula dm_chat_id.';

-- Sin policies: solo la service role key (backend-js) la lee.
alter table public.zernio_comments enable row level security;
