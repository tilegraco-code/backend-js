// Comentarios de Instagram / Facebook vía Zernio: el Buddy responde por privado y se
// publica una respuesta pública corta. Ver docs/zernio-canal-plan.md.
//
// Mismo patrón que las preguntas de MercadoLibre: el agente se invoca directo
// (invokeAgent + recordAgentUse) con un thread propio por comentario y las reglas en
// `instructions`, sin pasar por la bandeja.
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { invokeAgent, recordAgentUse } from './agent-runtime.service';
import { ZernioApiError, zernioApiService } from './zernio-api.service';
import { providerFromPlatform } from './zernio.service';
import type { ZernioWebhookPayload } from '../types/zernio';
import {
  buildPrivateMessage,
  buildPublicReply,
  pickRule,
  type CommentRule,
} from './zernio-comment-rules.shape';

export const COMMENT_PLATFORMS = new Set(['instagram', 'facebook', 'tiktok']);
/** Donde Meta permite responder un comentario por privado. TikTok no: ahí se responde en público. */
const PRIVATE_REPLY_PLATFORMS = new Set(['instagram', 'facebook']);
/**
 * Tope de un comentario de TikTok. No está en las docs de Zernio: es el límite conocido de
 * la app (150). Si TikTok lo rechaza igual, queda en el error del comentario.
 */
export const TIKTOK_COMMENT_MAX = 150;

/** Corta en la última palabra que entra, con "…". */
export function fitComment(text: string, max = TIKTOK_COMMENT_MAX): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}
/** Ventana en la que el chat de DM recibe el contexto del comentario que lo originó. */
const ORIGIN_CONTEXT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Respuestas públicas. Varias y rotadas: la misma frase en cada comentario de la
 * cuenta se ve automática y Meta la puede tratar como spam.
 */
const PUBLIC_REPLIES = [
  '¡Hola{u}! Te escribimos por privado 📩',
  '¡Gracias por tu comentario{u}! Te mandamos un mensaje privado 💬',
  '¡Hola{u}! Te respondimos por mensaje directo 😊',
  '¡Gracias{u}! Revisá tus mensajes, te escribimos por privado 📩',
];

export function publicReplyFor(commentId: string, username: string | null): string {
  let h = 0;
  for (const ch of commentId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const tpl = PUBLIC_REPLIES[h % PUBLIC_REPLIES.length];
  return tpl.replace('{u}', username ? ` @${username.replace(/^@/, '')}` : '');
}

export function commentChatId(commentId: string): string {
  return `zc:${commentId}`;
}

function buildInstructions(input: { platform: string; postContent: string | null; permalink: string | null }): string {
  if (input.platform === 'tiktok') {
    const reglas = [
      'Alguien comentó un video de TikTok. Tu respuesta se publica DEBAJO DEL COMENTARIO: la ve todo el mundo, no solo quien comentó.',
      `Máximo ${TIKTOK_COMMENT_MAX} caracteres, en una sola línea, tono cercano. Sin links, teléfonos ni emails.`,
      'Si la consulta necesita datos personales o más detalle, invitá a seguir por mensaje directo.',
      'Si no tenés información para responder con seguridad, usá la herramienta transferir_conversacion en lugar de inventar.',
    ];
    const bloques = [`[Reglas]\n${reglas.map((r) => `- ${r}`).join('\n')}`];
    if (input.postContent?.trim()) bloques.push(`[Video comentado]\nDescripción: ${input.postContent.trim().slice(0, 1500)}`);
    bloques.push('[Comentario]');
    return bloques.join('\n\n');
  }
  const red = input.platform === 'facebook' ? 'Facebook' : 'Instagram';
  const reglas = [
    `Alguien comentó una publicación de ${red}. Tu respuesta le llega por MENSAJE PRIVADO (DM), no en los comentarios: ahí ya se le respondió en público que le escribimos por privado.`,
    'Es el primer mensaje de la conversación: saludá, respondé lo que comentó y, si corresponde, invitalo a seguir por este chat.',
    'Breve y en texto plano: sin links acortados ni formato. Si el comentario no pide nada (un emoji, un elogio), agradecé en una línea.',
    'Si no tenés información para responder con seguridad, usá la herramienta transferir_conversacion en lugar de inventar.',
  ];
  const bloques = [`[Reglas]\n${reglas.map((r) => `- ${r}`).join('\n')}`];
  const post = [input.postContent?.trim() ? `Texto: ${input.postContent.trim().slice(0, 1500)}` : null, input.permalink ? `Link: ${input.permalink}` : null]
    .filter(Boolean)
    .join('\n');
  if (post) bloques.push(`[Publicación comentada]\n${post}`);
  bloques.push('[Comentario]');
  return bloques.join('\n\n');
}

async function patch(commentId: string, fields: Record<string, unknown>) {
  await supabase
    .from('zernio_comments')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('comment_id', commentId);
}

/** Deja el comentario en la bandeja como chat 'zc:' para que lo conteste una persona. */
async function surfaceForHuman(row: {
  comment_id: string;
  client_id: number;
  account_id: string;
  platform: string;
  author_username: string | null;
  author_name: string | null;
  text: string;
  commented_at: string;
  workflow_id: number | null;
}) {
  const chatId = commentChatId(row.comment_id);
  const preview = `💬 Comentario: ${row.text}`;
  const { error } = await supabase.from('unipile_chats').insert({
    client_id: row.client_id,
    chat_id: chatId,
    account_id: row.account_id,
    workflow_id: row.workflow_id,
    state: 'human',
    provider: providerFromPlatform(row.platform),
    contact_name: row.author_name || row.author_username || (row.platform === 'tiktok' ? 'Usuario de TikTok' : 'Usuario Desconocido'),
    contact_handle: row.author_username ? `@${row.author_username.replace(/^@/, '')}` : null,
    last_message_preview: preview.slice(0, 120),
    last_message_at: row.commented_at,
  });
  if (error && error.code !== '23505') throw error;
  await supabase.from('unipile_messages').insert({
    chat_id: chatId,
    client_id: row.client_id,
    message_id: `zc:${row.comment_id}`,
    content: preview,
    direction: 'incoming',
    sender_name: row.author_name || row.author_username,
    created_at: row.commented_at,
  });
  await supabase.rpc('increment_unipile_unread', { p_chat_id: chatId });
}

/** Detalle de un error de Zernio (details.privateReplyConsumed, etc.). */
function errorDetails(err: unknown): Record<string, unknown> {
  if (err instanceof ZernioApiError && err.body && typeof err.body === 'object') {
    const d = (err.body as { details?: unknown }).details;
    if (d && typeof d === 'object') return d as Record<string, unknown>;
  }
  return {};
}

export const zernioCommentsService = {
  /**
   * comment.received. Corre en background (después del ACK del webhook): el agente
   * puede tardar más que los 5 s que espera Zernio.
   */
  async process(payload: ZernioWebhookPayload & { comment?: ZernioComment; post?: ZernioPost }, log: FastifyBaseLogger) {
    const c = payload.comment;
    const accountId = payload.account?.accountId;
    if (!c?.id || !accountId || !c.text?.trim()) return;
    const platform = (c.platform ?? payload.account?.platform ?? '').toLowerCase();
    if (!COMMENT_PLATFORMS.has(platform)) return;
    // Propios (incluida nuestra respuesta pública) y respuestas dentro de un hilo: no se
    // contestan. Una respuesta a nuestra respuesta pública dispararía otra ronda.
    if (c.author?.isOwnAccount || c.isReply || c.parentCommentId) return;
    const platformPostId = c.platformPostId ?? payload.post?.platformPostId;
    if (!platformPostId) {
      log.warn({ commentId: c.id }, 'zernio comentarios: sin platformPostId — ignorado');
      return;
    }

    const { data: inbox } = await supabase
      .from('unipile_inboxes')
      .select('id, client_id, workflow_id, suspended, comments_enabled')
      .eq('account_id', accountId)
      .eq('source', 'zernio')
      .maybeSingle();
    if (!inbox) return;

    const cLog = log.child({ commentId: c.id, clientId: inbox.client_id });
    const commentedAt = c.createdAt ?? payload.timestamp ?? new Date().toISOString();
    const row = {
      comment_id: c.id,
      client_id: inbox.client_id as number,
      account_id: accountId,
      platform,
      platform_post_id: platformPostId,
      post_permalink: payload.post?.permalink ?? null,
      post_content: payload.post?.content ?? null,
      author_id: c.author?.id ?? null,
      author_username: c.author?.username ?? null,
      author_name: c.author?.name ?? null,
      text: c.text.trim(),
      commented_at: commentedAt,
    };

    // Idempotencia: Zernio entrega at-least-once y además re-lee los últimos comentarios
    // cada 10 min. El PK corta el duplicado antes de invocar al agente.
    const { error: insertError } = await supabase.from('zernio_comments').insert(row);
    if (insertError) {
      if (insertError.code !== '23505') cLog.error({ err: insertError }, 'zernio comentarios: insert falló');
      return;
    }

    if (inbox.suspended === true) return patch(c.id, { status: 'skipped', error: 'inbox_suspended' });

    // Campañas por palabra clave: mensaje fijo del cliente, sin Buddy. Aplican aunque
    // la respuesta del Buddy esté apagada (así se pueden hacer solo campañas).
    const { data: rules } = await supabase
      .from('zernio_comment_rules')
      .select('id, keyword, private_message, public_reply, post_url, file_name, file_token, enabled')
      .eq('inbox_id', inbox.id)
      .eq('enabled', true)
      .order('id', { ascending: true });
    const rule = pickRule((rules ?? []) as CommentRule[], { text: row.text, permalink: row.post_permalink });
    if (rule) {
      await this.replyWithRule({ ...row, rule }, cLog);
      return;
    }

    // Respuesta del Buddy: opcional por canal y apagada por defecto (la pública la ve todo el mundo).
    if (inbox.comments_enabled !== true) return patch(c.id, { status: 'skipped', error: 'comentarios_apagados' });

    const { data: wf } = inbox.workflow_id
      ? await supabase.from('workflow').select('agent_id, active').eq('id', inbox.workflow_id).maybeSingle()
      : { data: null };
    if (!wf?.agent_id) return patch(c.id, { status: 'skipped', error: 'sin_buddy' });

    const human = { ...row, workflow_id: inbox.workflow_id as number };
    const channel = `${platform}_comment`;
    const result = await invokeAgent(
      {
        agentId: wf.agent_id,
        // Un thread por comentario (como las preguntas de ML): el debounce del runtime
        // no descarta un comentario porque llegó otro del mismo usuario.
        chatId: commentChatId(c.id),
        message: row.text,
        senderName: row.author_name || row.author_username || 'Usuario',
        channel,
        extraContext: {
          instructions: buildInstructions({
            platform,
            postContent: row.post_content,
            permalink: row.post_permalink,
          }),
        },
      },
      cLog,
    );

    const reply = (result?.response ?? '').trim();
    if (!result || result.skipped || result.escalated || !reply) {
      await patch(c.id, {
        status: 'needs_human',
        error: result?.escalation_reason ?? (result ? 'sin_respuesta' : 'agent_error'),
      });
      await surfaceForHuman(human).catch((err) => cLog.error({ err }, 'zernio comentarios: no se pudo dejar en la bandeja'));
      return;
    }

    // TikTok no tiene respuesta privada a comentarios: la del Buddy va en público.
    if (!PRIVATE_REPLY_PLATFORMS.has(platform)) {
      const text = fitComment(reply);
      try {
        const pub = await zernioApiService.replyToComment({ accountId, postId: platformPostId, commentId: c.id, text });
        await patch(c.id, { status: 'replied', public_reply: text, public_reply_id: pub.commentId ?? null });
      } catch (err) {
        cLog.error({ err }, 'zernio comentarios: la respuesta pública falló');
        await patch(c.id, { status: 'failed', public_reply: text, error: (err as Error).message });
        return;
      }
      await recordAgentUse(
        { agentId: wf.agent_id, clientId: row.client_id, channel, question: row.text, response: text, usage: result.usage },
        cLog,
      );
      return;
    }

    // 1. Privado primero: la respuesta pública dice "te escribimos por privado", así que
    // solo sale si el privado salió.
    try {
      const sent = await zernioApiService.privateReply({ accountId, postId: platformPostId, commentId: c.id, text: reply });
      await patch(c.id, { status: 'replied', private_reply: reply, private_reply_message_id: sent.messageId ?? null });
    } catch (err) {
      const d = errorDetails(err);
      cLog.error({ err, details: d }, 'zernio comentarios: la respuesta privada falló');
      // 502 con outcome "unknown": Meta suele haberla entregado. No se reintenta (se
      // consumiría dos veces) ni se publica la pública.
      await patch(c.id, {
        status: 'failed',
        private_reply: reply,
        error: d.privateReplyConsumed ? 'private_reply_consumed' : String(d.privateReplyOutcome ?? (err as Error).message),
      });
      return;
    }

    await recordAgentUse(
      { agentId: wf.agent_id, clientId: row.client_id, channel, question: row.text, response: reply, usage: result.usage },
      cLog,
    );

    // 2. Pública corta.
    const publicText = publicReplyFor(c.id, row.author_username);
    try {
      const pub = await zernioApiService.replyToComment({ accountId, postId: platformPostId, commentId: c.id, text: publicText });
      await patch(c.id, { public_reply: publicText, public_reply_id: pub.commentId ?? null });
    } catch (err) {
      // La privada ya salió: que falle la pública no es grave.
      cLog.warn({ err }, 'zernio comentarios: la respuesta pública falló');
    }
  },

  /**
   * Respuesta de una campaña: privado fijo (con el link al archivo, si hay) y la
   * pública de la campaña o la rotativa. No usa IA, así que no cuenta como uso del Buddy.
   */
  async replyWithRule(
    input: {
      comment_id: string;
      account_id: string;
      platform_post_id: string;
      platform: string;
      author_username: string | null;
      rule: CommentRule;
    },
    log: FastifyBaseLogger,
  ) {
    const { comment_id: commentId, account_id: accountId, platform_post_id: postId, rule } = input;
    await patch(commentId, { rule_id: rule.id });

    // TikTok: el mensaje de la campaña se publica como respuesta al comentario (sin link:
    // en un comentario público no es clickeable y lo vería todo el mundo).
    if (!PRIVATE_REPLY_PLATFORMS.has(input.platform)) {
      const text = fitComment(rule.private_message);
      try {
        const pub = await zernioApiService.replyToComment({ accountId, postId, commentId, text });
        await patch(commentId, { status: 'replied', public_reply: text, public_reply_id: pub.commentId ?? null });
      } catch (err) {
        log.error({ err, ruleId: rule.id }, 'zernio campañas: la respuesta pública falló');
        await patch(commentId, { status: 'failed', public_reply: text, error: (err as Error).message });
      }
      return;
    }

    const message = buildPrivateMessage(rule, process.env.DASHBOARD_URL ?? null);

    try {
      const sent = await zernioApiService.privateReply({ accountId, postId, commentId, text: message });
      await patch(commentId, { status: 'replied', private_reply: message, private_reply_message_id: sent.messageId ?? null });
    } catch (err) {
      const d = errorDetails(err);
      log.error({ err, details: d, ruleId: rule.id }, 'zernio campañas: la respuesta privada falló');
      await patch(commentId, {
        status: 'failed',
        private_reply: message,
        error: d.privateReplyConsumed ? 'private_reply_consumed' : String(d.privateReplyOutcome ?? (err as Error).message),
      });
      return;
    }

    const publicText = rule.public_reply?.trim()
      ? buildPublicReply(rule.public_reply, input.author_username)
      : publicReplyFor(commentId, input.author_username);
    try {
      const pub = await zernioApiService.replyToComment({ accountId, postId, commentId, text: publicText });
      await patch(commentId, { public_reply: publicText, public_reply_id: pub.commentId ?? null });
    } catch (err) {
      log.warn({ err, ruleId: rule.id }, 'zernio campañas: la respuesta pública falló');
    }
    log.info({ commentId, ruleId: rule.id }, 'zernio campañas: comentario respondido con la campaña');
  },

  /**
   * message.sent de una respuesta privada: trae el conversationId del DM. Se crea el
   * chat de la bandeja con el comentario y la respuesta, y se vincula al comentario.
   * Devuelve true si el mensaje era una respuesta privada.
   */
  async linkPrivateReply(payload: ZernioWebhookPayload, log: FastifyBaseLogger): Promise<boolean> {
    const msg = payload.message;
    if (!msg?.conversationId || !COMMENT_PLATFORMS.has((msg.platform ?? '').toLowerCase())) return false;
    const ids = [msg.id, msg.platformMessageId].filter((x): x is string => !!x);
    if (!ids.length) return false;

    // El webhook puede ganarle a la respuesta del POST que guarda el messageId: un
    // reintento corto cubre esa carrera.
    let comment: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 3 && !comment; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 2000));
      const { data } = await supabase
        .from('zernio_comments')
        .select('*')
        .in('private_reply_message_id', ids)
        .maybeSingle();
      comment = data;
    }
    if (!comment) return false;

    const chatId = `zn:${msg.conversationId}`;
    const conv = payload.conversation ?? null;
    const name = (comment.author_name as string | null) || (comment.author_username as string | null) || conv?.participantName || 'Usuario Desconocido';
    const { data: inbox } = await supabase
      .from('unipile_inboxes')
      .select('workflow_id')
      .eq('account_id', comment.account_id as string)
      .eq('source', 'zernio')
      .maybeSingle();

    const sentAt = msg.sentAt ?? new Date().toISOString();
    const { error } = await supabase.from('unipile_chats').insert({
      client_id: comment.client_id,
      chat_id: chatId,
      account_id: comment.account_id,
      workflow_id: inbox?.workflow_id ?? null,
      state: 'ia',
      provider: providerFromPlatform(comment.platform as string),
      contact_name: name,
      contact_handle: conv?.participantUsername ?? (comment.author_username as string | null),
      last_message_preview: (msg.text ?? '').slice(0, 120),
      last_message_at: sentAt,
    });
    if (error && error.code !== '23505') {
      log.error({ err: error }, 'zernio comentarios: no se pudo crear el chat del DM');
      return true;
    }

    // Comentario (entrante) + respuesta privada (saliente), para que la bandeja muestre
    // de dónde salió la conversación.
    await supabase.from('unipile_messages').insert([
      {
        chat_id: chatId,
        client_id: comment.client_id,
        // Distinto del 'zc:' del chat de la bandeja: message_id es único global.
        message_id: `zcd:${comment.comment_id as string}`,
        content: `💬 Comentó en tu publicación: ${comment.text as string}`,
        direction: 'incoming',
        sender_name: name,
        created_at: comment.commented_at,
      },
      {
        chat_id: chatId,
        client_id: comment.client_id,
        message_id: msg.id ?? `zcr:${comment.comment_id as string}`,
        content: msg.text ?? (comment.private_reply as string | null) ?? '',
        direction: 'outgoing',
        sender_name: null,
        created_at: sentAt,
      },
    ]);
    await patch(comment.comment_id as string, { dm_chat_id: chatId });
    log.info({ chatId, commentId: comment.comment_id }, 'zernio comentarios: DM vinculado al comentario');
    return true;
  },

  /**
   * Contexto para el Buddy cuando el contacto contesta el DM que abrió un comentario:
   * el thread del DM es nuevo y no recuerda el comentario ni la respuesta.
   */
  async originInstructions(chatId: string): Promise<string | null> {
    const { data } = await supabase
      .from('zernio_comments')
      .select('platform, text, private_reply, post_content, post_permalink, commented_at')
      .eq('dm_chat_id', chatId)
      .order('commented_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!data || Date.now() - new Date(data.commented_at as string).getTime() > ORIGIN_CONTEXT_MS) return null;
    const red = data.platform === 'facebook' ? 'Facebook' : 'Instagram';
    const lines = [
      `[Origen de esta conversación] Empezó por un comentario en una publicación de ${red}.`,
      `Comentario: ${data.text}`,
      data.private_reply ? `Ya le respondiste por privado: ${data.private_reply}` : null,
      data.post_content ? `Publicación: ${(data.post_content as string).slice(0, 800)}` : null,
      data.post_permalink ? `Link: ${data.post_permalink}` : null,
    ].filter(Boolean);
    return `${lines.join('\n')}\n\n[Mensaje]`;
  },

  /**
   * Respuesta de una PERSONA desde la bandeja a un comentario que el Buddy no contestó
   * (chat 'zc:'): sale como respuesta privada. Solo una por comentario.
   */
  async humanPrivateReply(chatId: string, text: string, log: FastifyBaseLogger): Promise<{ messageId: string }> {
    const commentId = chatId.slice(3);
    const { data: c } = await supabase
      .from('zernio_comments')
      .select('comment_id, account_id, platform, platform_post_id, private_reply_message_id, public_reply_id, author_username')
      .eq('comment_id', commentId)
      .maybeSingle();
    if (!c) throw new CommentReplyError('Comentario no encontrado', 404);

    // TikTok: la persona responde en público, debajo del comentario.
    if (!PRIVATE_REPLY_PLATFORMS.has(c.platform)) {
      const out = fitComment(text);
      try {
        const pub = await zernioApiService.replyToComment({ accountId: c.account_id, postId: c.platform_post_id, commentId, text: out });
        await patch(commentId, { status: 'replied', public_reply: out, public_reply_id: pub.commentId ?? null });
        return { messageId: pub.commentId ?? `zcp:${commentId}:${Date.now()}` };
      } catch (err) {
        log.error({ err }, 'zernio comentarios: respuesta pública (humano) falló');
        throw new CommentReplyError('TikTok rechazó la respuesta', 422);
      }
    }
    if (c.private_reply_message_id) {
      throw new CommentReplyError('Ya se respondió este comentario por privado: seguí la conversación en el chat de DM', 422);
    }
    try {
      const sent = await zernioApiService.privateReply({
        accountId: c.account_id,
        postId: c.platform_post_id,
        commentId,
        text,
      });
      await patch(commentId, { status: 'replied', private_reply: text, private_reply_message_id: sent.messageId ?? null });
      await zernioApiService
        .replyToComment({ accountId: c.account_id, postId: c.platform_post_id, commentId, text: publicReplyFor(commentId, c.author_username) })
        .catch((err) => log.warn({ err }, 'zernio comentarios: la respuesta pública falló'));
      return { messageId: sent.messageId ?? `zcr:${commentId}` };
    } catch (err) {
      if (err instanceof CommentReplyError) throw err;
      const d = errorDetails(err);
      log.error({ err, details: d }, 'zernio comentarios: respuesta privada (humano) falló');
      throw new CommentReplyError(
        d.privateReplyConsumed
          ? 'Meta ya no permite responder este comentario por privado (ya se usó la respuesta o pasaron 7 días)'
          : 'Meta rechazó la respuesta privada',
        422,
      );
    }
  },
};

export class CommentReplyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type ZernioComment = {
  id?: string;
  postId?: string | null;
  platformPostId?: string | null;
  platform?: string;
  text?: string | null;
  author?: { id?: string; username?: string | null; name?: string | null; picture?: string | null; isOwnAccount?: boolean } | null;
  createdAt?: string | null;
  isReply?: boolean | null;
  parentCommentId?: string | null;
};

export type ZernioPost = {
  id?: string | null;
  platformPostId?: string | null;
  content?: string | null;
  imageUrl?: string | null;
  permalink?: string | null;
};
