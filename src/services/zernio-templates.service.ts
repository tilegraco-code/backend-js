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

type ZernioInbox = { id: number; account_id: string; followup_template: FollowupTemplate | null };

async function inboxFor(clientId: number, inboxId: number): Promise<ZernioInbox> {
  const { data, error } = await supabase
    .from('unipile_inboxes')
    .select('id, account_id, source, provider, followup_template')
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
    .select('id, account_id, followup_template, suspended, account_status')
    .eq('client_id', clientId)
    .eq('account_id', chat.account_id)
    .eq('source', 'zernio')
    .maybeSingle();
  if (!inbox) throw new TemplateError('Canal no encontrado', 404);
  if (inbox.suspended === true) throw new TemplateError('Canal desconectado: activá un plan para reactivarlo', 402);
  return { chat, inbox };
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
    return { templates, followup_template: inbox.followup_template };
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
    // Si era el del seguimiento, el seguimiento queda apagado.
    const f = inbox.followup_template;
    if (f && f.name === name && f.language === language) {
      await supabase.from('unipile_inboxes').update({ followup_template: null }).eq('id', inbox.id);
    }
  },

  /** Elige (o quita, con null) el template del seguimiento automático del canal. */
  async setFollowup(clientId: number, inboxId: number, tpl: FollowupTemplate | null, log: FastifyBaseLogger) {
    const inbox = await inboxFor(clientId, inboxId);
    if (tpl) {
      const summary = await approvedTemplate(inbox.account_id, tpl.name, tpl.language, log);
      if (summary.variables > 1) {
        throw new TemplateError('Para el seguimiento, el template puede tener como mucho una variable ({{1}} = nombre del contacto)', 400);
      }
    }
    const { error } = await supabase
      .from('unipile_inboxes')
      .update({ followup_template: tpl, updated_at: new Date().toISOString() })
      .eq('id', inbox.id);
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
   * Seguimiento automático de un chat de Zernio con el template del canal. Devuelve
   * false si el canal no tiene template (el chat no debería haber sido candidato).
   */
  async sendFollowup(
    candidate: { id: number; chat_id: string; client_id: number; account_id: string; contact_name: string | null },
    log: FastifyBaseLogger,
  ): Promise<boolean> {
    const { data: inbox } = await supabase
      .from('unipile_inboxes')
      .select('followup_template')
      .eq('client_id', candidate.client_id)
      .eq('account_id', candidate.account_id)
      .eq('source', 'zernio')
      .maybeSingle();
    const tpl = inbox?.followup_template as FollowupTemplate | null | undefined;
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
