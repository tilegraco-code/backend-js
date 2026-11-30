-- El template del seguimiento de WhatsApp Oficial pasa del canal al Buddy.
--
-- El seguimiento se prende en el Buddy (workflow.follow_up_enabled): tener el
-- template en el canal eran dos fuentes de la verdad. El template tiene que existir
-- (aprobado) en cada WhatsApp Oficial que atiende el Buddy; eso lo valida el backend
-- al elegirlo.

-- 1. Antes del deploy --------------------------------------------------------

alter table public.workflow
  add column if not exists follow_up_template jsonb;

comment on column public.workflow.follow_up_template is
  'Template de WhatsApp para el seguimiento en canales de Zernio (WhatsApp Oficial): {"name": "...", "language": "es_AR"}, aprobado y con 0 o 1 variable ({{1}} = nombre del contacto). Null = esos chats no reciben seguimiento. Los demás canales no lo usan.';

-- 2. DESPUÉS del deploy (el backend anterior lee esta columna en el cron) ------
--
-- alter table public.unipile_inboxes drop column if exists followup_template;
