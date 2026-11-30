// Templates de WhatsApp Oficial (Zernio): gestión por canal, envío desde la bandeja
// fuera de la ventana de 24 h y seguimiento automático. Ver docs/zernio-canal-plan.md.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { ZernioApiError, zernioApiService } from './zernio-api.service';
import {
  buildTemplateComponents,
  firstName,
  renderTemplate,
  summarizeTemplate,
  type TemplateInput,
  type TemplateSummary,
} from './zernio-templates.shape';

export class TemplateError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type FollowupTemplate = { name: string; language: string };

type ZernioInbox = { id: number; account_id: string };

async function inboxFor(clientId: number, inboxId: number): Promise<ZernioInbox> {
  const { data, error } = await supabase
    .from('unipile_inboxes')
    .select('id, account_id, source, provider')
    .eq('id', inboxId)
    .eq('client_id', clientId)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.source !== 'zernio' || data.provider !== 'WHATSAPP' || !data.account_id) {
    throw new TemplateError('Canal no encontrado', 404);
  }
  return data as ZernioInbox;
}

async function inboxForChat(clientId: number, chatId: string) {
  const { data: chat } = await supabase
    .from('unipile_chats')
    .select('chat_id, account_id, provider, contact_name')
    .eq('chat_id', chatId)
    .eq('client_id', clientId)
    .maybeSingle();
  if (!chat || !chatId.startsWith('zn:') || chat.provider !== 'WHATSAPP') {
    throw new TemplateError('Chat no encontrado', 404);
  }
  const { data: inbox } = await supabase
    .from('unipile_inboxes')
    .select('id, account_id, suspended, account_status')
    .eq('client_id', clientId)
    .eq('account_id', chat.account_id)
    .eq('source', 'zernio')
    .maybeSingle();
  if (!inbox) throw new TemplateError('Canal no encontrado', 404);
  if (inbox.suspended === true) throw new TemplateError('Canal desconectado: activá un plan para reactivarlo', 402);
  return { chat, inbox };
}

/** El Buddy (del cliente) y las cuentas de Zernio de los WhatsApp Oficial que atiende. */
async function workflowZernioAccounts(clientId: number, workflowId: number) {
  const { data: workflow } = await supabase
    .from('workflow')
    .select('id, follow_up_template')
    .eq('id', workflowId)
    .eq('client_id', clientId)
    .maybeSingle();
  if (!workflow) throw new TemplateError('Buddy no encontrado', 404);

  const { data: inboxes, error } = await supabase
    .from('unipile_inboxes')
    .select('account_id')
    .eq('client_id', clientId)
    .eq('workflow_id', workflowId)
    .eq('source', 'zernio')
    .eq('provider', 'WHATSAPP')
    .not('suspended', 'is', true);
  if (error) throw error;

  const accounts = (inboxes ?? []).map((i) => i.account_id as string | null).filter((a): a is string => !!a);
  return {
    workflow: workflow as { id: number; follow_up_template: FollowupTemplate | null },
    accounts,
  };
}

/** Error de Zernio/Meta → mensaje para el usuario. */
function zernioMessage(err: unknown): string {
  if (err instanceof ZernioApiError && err.body && typeof err.body === 'object') {
    const b = err.body as { error?: unknown; message?: unknown };
    const msg = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : null;
    if (msg) return msg;
  }
  return 'Error de WhatsApp al procesar el template';
}

async function withZernio<T>(fn: () => Promise<T>, log: FastifyBaseLogger, what: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    log.error({ err, body: err instanceof ZernioApiError ? err.body : undefined }, `zernio templates: ${what} falló`);
    const status = err instanceof ZernioApiError && err.status >= 400 && err.status < 500 ? 422 : 502;
    throw new TemplateError(zernioMessage(err), status);
  }
}

/** Persiste el saliente y actualiza el preview, como outgoingMessageService. */
async function persistOutgoing(clientId: number, chatId: string, messageId: string, content: string) {
  const now = new Date().toISOString();
  const { error } = await supabase.from('unipile_messages').insert({
    chat_id: chatId,
    client_id: clientId,
    message_id: messageId,
    content,
    direction: 'outgoing',
    sender_name: null,
    created_at: now,
  });
  if (error && error.code !== '23505') throw error;
  await supabase
    .from('unipile_chats')
    .update({ last_message_preview: content.slice(0, 120), last_message_at: now, updated_at: now })
    .eq('chat_id', chatId);
  return now;
}

async function approvedTemplate(accountId: string, name: string, language: string, log: FastifyBaseLogger) {
  const list = await withZernio(() => zernioApiService.listTemplates(accountId), log, 'listar');
  const t = list.find((x) => x.name === name && x.language === language);
  if (!t) throw new TemplateError('El template no existe en esta cuenta', 404);
  const summary = summarizeTemplate(t);
  if (summary.status !== 'APPROVED') {
    throw new TemplateError('El template todavía no está aprobado por Meta', 422);
  }
  return summary;
}

export const zernioTemplatesService = {
  async list(clientId: number, inboxId: number, log: FastifyBaseLogger) {
    const inbox = await inboxFor(clientId, inboxId);
    const raw = await withZernio(() => zernioApiService.listTemplates(inbox.account_id), log, 'listar');
    const templates = raw.map(summarizeTemplate);

    // El listado no trae el motivo del rechazo: se pide solo para los rechazados.
    await Promise.all(
      templates
        .filter((t) => t.status === 'REJECTED')
        .map(async (t) => {
          try {
            const full = await zernioApiService.getTemplate(inbox.account_id, t.name, t.language);
            t.rejected_reason = full.rejected_reason ?? null;
          } catch {
            /* sin motivo: se muestra solo el estado */
          }
        }),
    );

    templates.sort((a, b) => a.name.localeCompare(b.name) || a.language.localeCompare(b.language));
    return { templates };
  },

  async create(clientId: number, inboxId: number, input: TemplateInput, log: FastifyBaseLogger) {
    const inbox = await inboxFor(clientId, inboxId);
    const built = buildTemplateComponents(input);
    if (!built.ok) throw new TemplateError(built.error, 400);
    const t = await withZernio(
      () =>
        zernioApiService.createTemplate({
          accountId: inbox.account_id,
          name: input.name.trim(),
          category: input.category,
          language: input.language,
          components: built.components,
        }),
      log,
      'crear',
    );
    log.info({ clientId, inboxId, name: t.name, status: t.status }, 'zernio: template creado');
    return { name: t.name, language: t.language, status: (t.status ?? 'PENDING').toUpperCase() };
  },

  async remove(clientId: number, inboxId: number, name: string, language: string, log: FastifyBaseLogger) {
    const inbox = await inboxFor(clientId, inboxId);
    await withZernio(() => zernioApiService.deleteTemplate(inbox.account_id, name, language), log, 'borrar');

    // El Buddy que atiende este canal y lo usaba para el seguimiento se queda sin él:
    // mejor sin seguimiento que fallando en cada corrida del cron.
    const { data: row } = await supabase.from('unipile_inboxes').select('workflow_id').eq('id', inbox.id).maybeSingle();
    if (row?.workflow_id) {
      await supabase
        .from('workflow')
        .update({ follow_up_template: null })
        .eq('id', row.workflow_id)
        .eq('client_id', clientId)
        .contains('follow_up_template', { name, language });
    }
  },

  /**
   * Opciones de template de seguimiento para un Buddy: los aprobados con 0 o 1
   * variable que existen en TODOS los WhatsApp Oficial que atiende (el cron manda
   * el mismo template por cualquiera de ellos).
   */
  async followupOptions(clientId: number, workflowId: number, log: FastifyBaseLogger) {
    const { workflow, accounts } = await workflowZernioAccounts(clientId, workflowId);
    if (accounts.length === 0) {
      return { template: workflow.follow_up_template, inboxes: 0, options: [] as TemplateSummary[] };
    }

    const lists = await Promise.all(
      accounts.map((a) => withZernio(() => zernioApiService.listTemplates(a), log, 'listar')),
    );
    const usable = lists.map((l) =>
      l.map(summarizeTemplate).filter((t) => t.status === 'APPROVED' && t.variables <= 1),
    );
    const key = (t: { name: string; language: string }) => `${t.name}::${t.language}`;
    const options = usable[0].filter((t) => usable.every((l) => l.some((x) => key(x) === key(t))));
    options.sort((a, b) => a.name.localeCompare(b.name));
    return { template: workflow.follow_up_template, inboxes: accounts.length, options };
  },

  /** Elige (o quita, con null) el template del seguimiento de un Buddy. */
  async setFollowup(clientId: number, workflowId: number, tpl: FollowupTemplate | null, log: FastifyBaseLogger) {
    const { accounts } = await workflowZernioAccounts(clientId, workflowId);
    if (tpl) {
      if (accounts.length === 0) {
        throw new TemplateError('Este Buddy no atiende ningún WhatsApp Oficial', 400);
      }
      for (const account of accounts) {
        const summary = await approvedTemplate(account, tpl.name, tpl.language, log);
        if (summary.variables > 1) {
          throw new TemplateError('Para el seguimiento, el template puede tener como mucho una variable ({{1}} = nombre del contacto)', 400);
        }
      }
    }
    const { error } = await supabase
      .from('workflow')
      .update({ follow_up_template: tpl })
      .eq('id', workflowId)
      .eq('client_id', clientId);
    if (error) throw error;
  },

  /** Templates aprobados que se pueden mandar en un chat (para el selector de la bandeja). */
  async approvedForChat(clientId: number, chatId: string, log: FastifyBaseLogger): Promise<TemplateSummary[]> {
    const { inbox } = await inboxForChat(clientId, chatId);
    const raw = await withZernio(() => zernioApiService.listTemplates(inbox.account_id as string), log, 'listar');
    return raw.map(summarizeTemplate).filter((t) => t.status === 'APPROVED');
  },

  /** Envía un template en un chat y lo deja en la bandeja con las variables completadas. */
  async sendToChat(
    clientId: number,
    input: { chatId: string; name: string; language: string; params: string[] },
    log: FastifyBaseLogger,
  ): Promise<{ message_id: string; content: string }> {
    const { inbox } = await inboxForChat(clientId, input.chatId);
    if (inbox.account_status && inbox.account_status !== 'connected') {
      throw new TemplateError('Inbox no conectado', 422);
    }
    const summary = await approvedTemplate(inbox.account_id as string, input.name, input.language, log);
    const params = input.params.map((p) => p.trim());
    if (params.length < summary.variables || params.slice(0, summary.variables).some((p) => !p)) {
      throw new TemplateError('Completá todas las variables del template', 400);
    }

    const resp = await withZernio(
      () =>
        zernioApiService.sendTemplate({
          conversationId: input.chatId.slice(3),
          accountId: inbox.account_id as string,
          name: input.name,
          language: input.language,
          bodyParams: params.slice(0, summary.variables),
        }),
      log,
      'enviar',
    );
    const messageId = resp.messageId ?? randomUUID();
    const content = renderTemplate(summary, params);
    await persistOutgoing(clientId, input.chatId, messageId, content);
    return { message_id: messageId, content };
  },

  /**
   * Seguimiento automático de un chat de Zernio con el template del Buddy. Devuelve
   * false si el Buddy no tiene template (el chat no debería haber sido candidato).
   */
  async sendFollowup(
    candidate: {
      id: number;
      chat_id: string;
      client_id: number;
      account_id: string;
      workflow_id: number;
      contact_name: string | null;
    },
    log: FastifyBaseLogger,
  ): Promise<boolean> {
    const { data: wf } = await supabase
      .from('workflow')
      .select('follow_up_template')
      .eq('id', candidate.workflow_id)
      .maybeSingle();
    const tpl = wf?.follow_up_template as FollowupTemplate | null | undefined;
    if (!tpl) return false;

    const summary = await approvedTemplate(candidate.account_id, tpl.name, tpl.language, log);
    const params = summary.variables >= 1 ? [firstName(candidate.contact_name)] : [];
    const resp = await withZernio(
      () =>
        zernioApiService.sendTemplate({
          conversationId: candidate.chat_id.slice(3),
          accountId: candidate.account_id,
          name: tpl.name,
          language: tpl.language,
          bodyParams: params,
          // Un reintento del cron no debe duplicar el seguimiento del mismo chat.
          idempotencyKey: `followup:${candidate.chat_id}:${new Date().toISOString().slice(0, 10)}`,
        }),
      log,
      'seguimiento',
    );
    const content = renderTemplate(summary, params);
    const now = await persistOutgoing(candidate.client_id, candidate.chat_id, resp.messageId ?? randomUUID(), content);
    await supabase.from('unipile_chats').update({ follow_up_sent_at: now }).eq('id', candidate.id);
    return true;
  },
};
