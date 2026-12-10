// Webhooks de Zernio: mensajes entrantes, ecos de salientes y estado de cuentas.
// Mismo flujo que Evolution/Unipile: persistir en unipile_chats/unipile_messages,
// ACK inmediato, y en background bajar adjuntos + ejecutar el turno del agente.
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import type { N8nForwardPayload } from './n8n-forward';
import {
  describeForInbox,
  ingestAttachments,
  kindFromMime,
  signAttachments,
  type PendingAttachment,
} from './attachment-ingest.service';
import { zernioApiService } from './zernio-api.service';
import { providerFromPlatform } from './zernio.service';
import { zernioCommentsService } from './zernio-comments.service';
import type { ZernioAttachment, ZernioWebhookPayload } from '../types/zernio';

type ProcessResult =
  | { ok: true; skipped?: string }
  | { ok: false; status: number; error: string };

type PendingIngest = {
  clientId: number;
  chatId: string;
  messageId: string;
  attachments: PendingAttachment[];
};

export type ZernioMessageResult = ProcessResult & {
  channel?: string;
  forward?: { workflowId: number; payload: N8nForwardPayload };
  ingest?: PendingIngest;
};

/** chat_id propio: Zernio da un conversationId único global, solo lo prefijamos. */
export function chatIdFor(conversationId: string): string {
  return `zn:${conversationId}`;
}

export function conversationIdFrom(chatId: string): string | null {
  return chatId.startsWith('zn:') ? chatId.slice(3) : null;
}

// Mime aproximado por tipo: el real lo da el content-type al bajar el archivo.
const MIME_BY_TYPE: Record<string, string> = {
  image: 'image/jpeg',
  video: 'video/mp4',
  audio: 'audio/ogg',
  file: 'application/octet-stream',
};

function toPending(attachments: ZernioAttachment[] | null | undefined): PendingAttachment[] {
  return (attachments ?? [])
    // Stickers y "share" (posts/reels compartidos) son ruido para el agente.
    .filter((a) => a.url && a.type && a.type in MIME_BY_TYPE)
    .map((a) => ({
      providerId: '',
      url: a.url,
      mime: a.mimeType || MIME_BY_TYPE[a.type as string] || 'application/octet-stream',
      name: a.filename ?? a.name ?? null,
    }));
}

type ResolvedInbox = {
  id: number;
  client_id: number;
  workflow_id: number | null;
  suspended: boolean | null;
  response_delay_seconds: number | null;
  typing_indicator: boolean | null;
};

// Canales de Zernio que muestran "escribiendo…". TikTok no lo soporta.
const TYPING_PROVIDERS = new Set(['WHATSAPP', 'INSTAGRAM', 'MESSENGER']);

/**
 * NULL = default del canal. En WhatsApp arranca apagado: el "escribiendo…" marca el mensaje
 * como leído, así que el contacto ve el tilde azul antes de que llegue la respuesta.
 */
export function typingEnabled(provider: string, setting: boolean | null): boolean {
  if (!TYPING_PROVIDERS.has(provider)) return false;
  return setting ?? provider !== 'WHATSAPP';
}

async function resolveInbox(accountId: string): Promise<ResolvedInbox | null> {
  const { data } = await supabase
    .from('unipile_inboxes')
    .select('id, client_id, workflow_id, suspended, response_delay_seconds, typing_indicator')
    .eq('account_id', accountId)
    .eq('source', 'zernio')
    .maybeSingle();
  return data ?? null;
}

export const zernioWebhookService = {
  /**
   * message.received y message.sent. Devuelve qué hacer en background, sin hacerlo.
   */
  async processMessage(payload: ZernioWebhookPayload, log: FastifyBaseLogger): Promise<ZernioMessageResult> {
    const msg = payload.message;
    const accountId = payload.account?.accountId;
    if (!msg?.id || !msg.conversationId || !accountId) {
      return { ok: true, skipped: 'incomplete' };
    }

    const isOwn = payload.event === 'message.sent' || msg.direction === 'outgoing';

    // Lo que mandamos nosotros por la API ya quedó persistido en outgoingMessageService.
    // Los que sí importan son los que el dueño manda desde la app (coexistencia).
    if (isOwn && (msg.sentVia === 'api' || msg.source === 'cloud_api')) {
      return { ok: true, skipped: 'own_api_echo' };
    }

    // Meta a veces re-entrega un mensaje ya recibido como "no disponible" (código
    // 131060): mismo id, texto "[Unsupported message]". Visto en producción 1 s
    // después del original. No es un mensaje del contacto.
    if (payload.metadata && 'unsupported' in payload.metadata) {
      log.info({ accountId, messageId: msg.id, unsupported: payload.metadata.unsupported }, 'zernio: mensaje no soportado — ignorado');
      return { ok: true, skipped: 'unsupported' };
    }

    const inbox = await resolveInbox(accountId);
    if (!inbox) {
      log.warn({ accountId }, 'zernio: cuenta sin inbox — ignorado');
      return { ok: true, skipped: 'unknown_account' };
    }
    if (inbox.suspended === true) {
      log.warn({ accountId, inbox_id: inbox.id }, 'zernio: mensaje en inbox suspendido — ignorado');
      return { ok: true, skipped: 'inbox_suspended' };
    }

    // Zernio entrega at-least-once. El duplicado se corta ANTES de tocar el chat: si
    // no, pisa el preview y suma un no leído aunque el insert del mensaje falle después.
    const { data: dup } = await supabase
      .from('unipile_messages')
      .select('message_id')
      .eq('message_id', msg.id)
      .maybeSingle();
    if (dup) return { ok: true, skipped: 'duplicate' };

    const text = (msg.text ?? '').trim();
    const pending = toPending(msg.attachments);
    if (!text && pending.length === 0) {
      return { ok: true, skipped: 'no_content' };
    }
    const contentText =
      text || describeForInbox(pending.map((a) => ({ kind: kindFromMime(a.mime), name: a.name })));

    const chatId = chatIdFor(msg.conversationId);
    const messageId = msg.id;
    const provider = providerFromPlatform(msg.platform ?? payload.account?.platform);
    const msgAt = msg.sentAt ?? payload.timestamp ?? new Date().toISOString();
    const clientId = inbox.client_id;
    const workflowId = inbox.workflow_id ?? null;

    // En message.sent el sender es la cuenta propia: el contacto sale de la conversación.
    const conv = payload.conversation ?? null;
    const contactHandle = isOwn
      ? (conv?.participantId ?? null)
      : (msg.sender?.phoneNumber ?? msg.sender?.username ?? msg.sender?.id ?? null);
    const contactName = isOwn
      ? (conv?.participantName ?? contactHandle ?? 'Usuario Desconocido')
      : (msg.sender?.name?.trim() || contactHandle || 'Usuario Desconocido');
    const contactAvatar = isOwn ? (conv?.participantPicture ?? null) : (msg.sender?.picture ?? null);

    log.info(
      { accountId, chatId, event: payload.event, isOwn, source: msg.source, sentVia: msg.sentVia },
      'zernio webhook procesando mensaje',
    );

    const { error: insertError } = await supabase.from('unipile_chats').insert({
      client_id: clientId,
      chat_id: chatId,
      account_id: accountId,
      workflow_id: workflowId,
      state: 'ia',
      provider,
      contact_id: isOwn ? null : (msg.sender?.contactId ?? null),
      contact_name: contactName,
      contact_handle: contactHandle,
      contact_avatar_url: contactAvatar,
      last_message_preview: contentText.slice(0, 120),
      last_message_at: msgAt,
    });

    if (insertError) {
      if (insertError.code !== '23505') {
        log.error({ err: insertError }, 'zernio: chat insert error');
        return { ok: false, status: 500, error: 'DB error (chat)' };
      }
      const patch: Record<string, unknown> = {
        last_message_preview: contentText.slice(0, 120),
        last_message_at: msgAt,
        updated_at: new Date().toISOString(),
      };
      if (workflowId !== null) patch.workflow_id = workflowId;
      // El entrante es la fuente autoritativa del contacto.
      if (!isOwn) {
        patch.contact_name = contactName;
        patch.contact_handle = contactHandle;
        if (contactAvatar) patch.contact_avatar_url = contactAvatar;
      }
      await supabase.from('unipile_chats').update(patch).eq('chat_id', chatId);
    }

    if (!isOwn) {
      await supabase.rpc('increment_unipile_unread', { p_chat_id: chatId });
    }

    const { error: msgError } = await supabase.from('unipile_messages').insert({
      chat_id: chatId,
      client_id: clientId,
      message_id: messageId,
      content: contentText,
      direction: isOwn ? 'outgoing' : 'incoming',
      sender_name: isOwn ? null : contactName,
      created_at: msgAt,
    });
    if (msgError && msgError.code !== '23505') {
      log.error({ err: msgError }, 'zernio: message insert error');
      return { ok: false, status: 500, error: 'DB error (message)' };
    }
    // Zernio entrega at-least-once: un duplicado no vuelve a disparar al agente.
    const isNewMessage = !msgError;

    // El dueño contestó desde la app (WhatsApp Business en coexistencia, Instagram,
    // Messenger): el chat pasa a Humano para que el Buddy no se le cruce. Se vuelve a IA
    // desde la bandeja. Solo con mensajes nuevos: un reintento del webhook no pisa un
    // cambio manual posterior.
    if (isOwn && isNewMessage) {
      await supabase
        .from('unipile_chats')
        .update({ state: 'human', updated_at: new Date().toISOString() })
        .eq('chat_id', chatId)
        .eq('state', 'ia');
      log.info({ chatId, source: msg.source, sentVia: msg.sentVia }, 'zernio: el dueño respondió desde la app — chat a Humano');
    }

    const ingest: PendingIngest | undefined =
      isNewMessage && pending.length > 0
        ? { clientId, chatId, messageId, attachments: pending }
        : undefined;

    const channel = provider.toLowerCase();

    if (!isOwn && isNewMessage) {
      const { data: chat } = await supabase
        .from('unipile_chats')
        .select('state, workflow_id')
        .eq('chat_id', chatId)
        .single();

      if (chat?.state === 'ia' && chat.workflow_id) {
        // DM que empezó por un comentario: el thread del agente es nuevo y no lo recuerda.
        const instructions =
          provider === 'INSTAGRAM' || provider === 'MESSENGER'
            ? await zernioCommentsService.originInstructions(chatId).catch(() => null)
            : null;
        return {
          ok: true,
          channel,
          ingest,
          forward: {
            workflowId: chat.workflow_id,
            payload: {
              chat_id: chatId,
              nombre: contactName,
              question: contentText,
              response_delay_seconds: inbox.response_delay_seconds,
              ...(typingEnabled(provider, inbox.typing_indicator)
                ? { typing: { conversationId: msg.conversationId, accountId } }
                : {}),
              ...(instructions ? { instructions } : {}),
            },
          },
        };
      }
    }

    return { ok: true, channel, ingest };
  },

  /** Adjuntos y turno del agente, en ese orden (ver evolutionWebhookService.runBackground). */
  async runBackground(
    result: ZernioMessageResult,
    log: FastifyBaseLogger,
    dispatch: (payload: N8nForwardPayload, workflowId: number, channel: string, log: FastifyBaseLogger) => Promise<void>,
  ): Promise<void> {
    if (result.ingest) {
      const { clientId, chatId, messageId, attachments } = result.ingest;
      const stored = await ingestAttachments(
        {
          clientId,
          chatId,
          messageId,
          attachments,
          fetchBytes: (a) => zernioApiService.downloadMedia(a.url ?? ''),
        },
        log,
      );

      if (stored.length > 0) {
        const { error } = await supabase
          .from('unipile_messages')
          .update({ attachments: stored })
          .eq('message_id', messageId);
        if (error) log.error({ err: error, messageId }, 'adjuntos: update del mensaje falló');

        if (result.forward) {
          result.forward.payload.attachments = await signAttachments(stored, log);
        }
      }
    }

    if (result.forward) {
      await dispatch(result.forward.payload, result.forward.workflowId, result.channel ?? 'whatsapp', log);
    }
  },

  /**
   * account.connected / account.disconnected → account_status del inbox.
   *
   * WhatsApp en coexistencia se cae solo si el dueño no abre la app en ~14 días
   * (reason PRIMARY_INACTIVITY): ese es el caso que este evento tiene que reflejar.
   */
  async processAccountEvent(payload: ZernioWebhookPayload, log: FastifyBaseLogger): Promise<ProcessResult> {
    const accountId = payload.account?.accountId;
    if (!accountId) return { ok: true, skipped: 'no_account' };

    const inbox = await resolveInbox(accountId);
    if (!inbox) return { ok: true, skipped: 'unknown_account' };
    // Suspendido: el estado lo fija el corte de ciclo de vida, no el proveedor.
    if (inbox.suspended === true) return { ok: true, skipped: 'inbox_suspended' };

    // restricted = Meta/la plataforma bloquea la cuenta (calidad, verificación, token
    // vencido): se muestra como Error. recovered/connected la vuelven a Conectado.
    const accountStatus =
      payload.event === 'account.connected' || payload.event === 'account.recovered'
        ? 'connected'
        : payload.event === 'account.restricted'
          ? 'error'
          : 'disconnected';
    log.info(
      {
        accountId,
        event: payload.event,
        reason: payload.account?.reason ?? (payload as { restriction?: { reason?: string } }).restriction?.reason,
        reasonCode: payload.account?.reasonCode,
        disconnectionType: payload.account?.disconnectionType,
      },
      'zernio: cambio de estado de cuenta',
    );

    const { error } = await supabase
      .from('unipile_inboxes')
      .update({ account_status: accountStatus, updated_at: new Date().toISOString() })
      .eq('id', inbox.id);
    if (error) {
      log.error({ err: error }, 'zernio: account status DB error');
      return { ok: false, status: 500, error: 'DB error' };
    }
    return { ok: true };
  },
};
