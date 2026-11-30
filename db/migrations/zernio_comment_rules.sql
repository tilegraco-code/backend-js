-- Campañas por palabra clave en comentarios (Instagram / Facebook vía Zernio).
-- Ver docs/zernio-canal-plan.md.
--
-- "Comentá TIEMPO y te lo mando": si un comentario contiene la palabra clave (palabra
-- completa, sin importar mayúsculas ni tildes), se responde por privado con un mensaje
-- FIJO del cliente, sin pasar por el Buddy. Si no coincide ninguna regla, sigue el
-- flujo normal (Buddy, si comments_enabled).
--
-- La respuesta privada de Meta solo admite texto: el archivo de la campaña viaja como
-- link permanente {DASHBOARD_URL}/f/{file_token}, que redirige a una URL firmada del
-- bucket privado chat-attachments.

create table if not exists public.zernio_comment_rules (
  id              bigint generated always as identity primary key,
  client_id       integer     not null references public.client(client_id) on delete cascade,
  inbox_id        bigint      not null references public.unipile_inboxes(id) on delete cascade,
  keyword         text        not null,
  private_message text        not null,
  public_reply    text,
  post_url        text,
  file_path       text,
  file_name       text,
  file_token      text        unique,
  enabled         boolean     not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists zernio_comment_rules_inbox_idx on public.zernio_comment_rules (inbox_id);

comment on column public.zernio_comment_rules.keyword is
  'Palabra o frase. Coincide como palabra(s) completa(s) en cualquier parte del comentario, sin distinguir mayúsculas ni tildes.';
comment on column public.zernio_comment_rules.public_reply is
  'Respuesta pública propia de la campaña ({usuario} = @autor). Null = la rotativa por defecto.';
comment on column public.zernio_comment_rules.post_url is
  'Link de la publicación a la que aplica. Null = todas las publicaciones del canal.';

alter table public.zernio_comments
  add column if not exists rule_id bigint references public.zernio_comment_rules(id) on delete set null;

create index if not exists zernio_comments_rule_idx on public.zernio_comments (rule_id);

-- Sin policies: backend-js y el dashboard (service role) la leen.
alter table public.zernio_comment_rules enable row level security;
