// Cliente HTTP de Zernio (https://docs.zernio.com). Una sola API key para toda la
// plataforma; cada cliente de Tilegra es un "profile" de Zernio.
import { randomUUID } from 'node:crypto';

const BASE_URL = 'https://zernio.com/api/v1';

function apiKey(): string {
  const key = process.env.ZERNIO_API_KEY;
  if (!key) throw new Error('ZERNIO_API_KEY no configurada');
  return key;
}

export class ZernioApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

async function request<T>(
  method: string,
  path: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, v);
  }

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    throw new ZernioApiError(`Zernio ${method} ${path} → ${res.status}`, res.status, data);
  }
  return data as T;
}

export type ZernioConnectPlatform = 'whatsapp' | 'instagram' | 'facebook' | 'tiktok';

export type ZernioProfile = { _id: string; name: string; externalId?: string | null };
export type ZernioAccount = {
  _id: string;
  platform?: string;
  profileId?: string | { _id?: string } | null;
  username?: string | null;
  displayName?: string | null;
  isActive?: boolean;
  phoneNumber?: string | null;
  /** Solo WhatsApp. Verificado contra una cuenta real (2026-11-30). */
  metadata?: {
    wabaId?: string | null;
    isCoexistence?: boolean | null;
    qualityRating?: string | null;
    messagingLimitTier?: string | null;
    metaSendBlocked?: boolean | null;
    metaSendBlockReasons?: string[] | null;
    metaSendBlockSolution?: string | null;
    metaSendBlockCheckedAt?: string | null;
  } | null;
};

export type ZernioTemplateComponent = {
  /** El listado lo devuelve en mayúsculas (BODY); al crear se manda en minúsculas. */
  type?: string;
  format?: string;
  text?: string;
  buttons?: unknown[];
  [key: string]: unknown;
};

export type ZernioTemplate = {
  id?: string;
  name: string;
  /** PENDING | APPROVED | REJECTED | IN_APPEAL | PAUSED | DISABLED | PENDING_DELETION */
  status?: string;
  category?: string;
  language: string;
  components?: ZernioTemplateComponent[];
  rejected_reason?: string | null;
};

/** El profileId de una cuenta puede venir como string o poblado como objeto. */
export function accountProfileId(account: ZernioAccount): string | null {
  const p = account.profileId;
  if (!p) return null;
  return typeof p === 'string' ? p : (p._id ?? null);
}

export const zernioApiService = {
  async createProfile(input: { name: string; externalId: string }): Promise<ZernioProfile> {
    const res = await request<{ profile: ZernioProfile }>('POST', '/profiles', { body: input });
    return res.profile;
  },

  /** Cuentas conectadas de un profile, opcionalmente filtradas por plataforma. */
  async listAccounts(profileId: string, platform?: string): Promise<ZernioAccount[]> {
    const res = await request<{ accounts?: ZernioAccount[] }>('GET', '/accounts', {
      query: { profileId, platform, status: 'connected', limit: '100' },
    });
    return res.accounts ?? [];
  },

  async getAccount(accountId: string): Promise<ZernioAccount> {
    const res = await request<{ account: ZernioAccount }>(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}`,
    );
    return res.account;
  },

  /** Desconecta la cuenta (Zernio da 1 h de gracia para reconectar con el mismo id). */
  async deleteAccount(accountId: string): Promise<void> {
    try {
      await request('DELETE', `/accounts/${encodeURIComponent(accountId)}`);
    } catch (err) {
      // Repetir el DELETE devuelve 404: ya está borrada, que es lo que queríamos.
      if (err instanceof ZernioApiError && err.status === 404) return;
      throw err;
    }
  },

  /**
   * URL de alta de una cuenta. WhatsApp va con `onboarding=business_app` (coexistencia:
   * el número sigue funcionando en la app WhatsApp Business del cliente). Instagram va
   * por Instagram Login (no exige página de Facebook). `reconnectAccountId` refresca una
   * cuenta existente en el lugar: mismo accountId e historial.
   */
  async getConnectUrl(input: {
    platform: ZernioConnectPlatform;
    profileId: string;
    redirectUrl: string;
    reconnectAccountId?: string;
  }): Promise<string> {
    const query: Record<string, string | undefined> = {
      profileId: input.profileId,
      redirect_url: input.redirectUrl,
      reconnectAccountId: input.reconnectAccountId,
    };
    if (input.platform === 'whatsapp') query.onboarding = 'business_app';
    if (input.platform === 'instagram' || input.platform === 'facebook') {
      query.scopes = 'messaging,comments';
    }
    const res = await request<{ authUrl: string }>('GET', `/connect/${input.platform}`, { query });
    return res.authUrl;
  },

  /**
   * Respuesta de texto en una conversación existente. `humanAgent` agrega la etiqueta
   * HUMAN_AGENT de Meta (Instagram/Messenger): permite responder hasta 7 días después
   * del último mensaje del contacto, solo si escribe una persona.
   */
  async sendMessage(input: {
    conversationId: string;
    accountId: string;
    text: string;
    idempotencyKey?: string;
    humanAgent?: boolean;
  }): Promise<{ messageId?: string; conversationId?: string }> {
    const res = await request<{ data?: { messageId?: string; conversationId?: string } }>(
      'POST',
      `/inbox/conversations/${encodeURIComponent(input.conversationId)}/messages`,
      {
        body: {
          accountId: input.accountId,
          message: input.text,
          ...(input.humanAgent ? { messagingType: 'MESSAGE_TAG', messageTag: 'HUMAN_AGENT' } : {}),
        },
        headers: { 'Idempotency-Key': input.idempotencyKey ?? randomUUID() },
      },
    );
    return res.data ?? {};
  },

  /**
   * "Escribiendo…" en la conversación. Best-effort: Zernio devuelve 200 aunque la plataforma
   * no lo soporte (`success: false`). Dura ~25 s en WhatsApp (y marca el último mensaje
   * como leído), 20 s en Messenger; se corta solo cuando llega la respuesta.
   * https://docs.zernio.com/messages/send-typing-indicator
   */
  async sendTyping(input: { conversationId: string; accountId: string }): Promise<boolean> {
    const res = await request<{ success?: boolean }>(
      'POST',
      `/inbox/conversations/${encodeURIComponent(input.conversationId)}/typing`,
      { body: { accountId: input.accountId } },
    );
    return res?.success === true;
  },

  // ---------- Comentarios (Instagram / Facebook) ----------

  /**
   * Respuesta pública a un comentario. `postId` = id de la publicación en la plataforma
   * (comment.platformPostId), `commentId` = comment.id del webhook.
   */
  async replyToComment(input: {
    accountId: string;
    postId: string;
    commentId: string;
    text: string;
  }): Promise<{ commentId?: string }> {
    const res = await request<{ data?: { commentId?: string } }>(
      'POST',
      `/inbox/comments/${encodeURIComponent(input.postId)}`,
      {
        body: { accountId: input.accountId, message: input.text, commentId: input.commentId },
        headers: { 'Idempotency-Key': `cpub:${input.commentId}` },
      },
    );
    return res.data ?? {};
  },

  /**
   * Respuesta PRIVADA (DM) a quien comentó. Meta permite UNA por comentario y dentro de
   * 7 días: un 400 con details.privateReplyConsumed no se reintenta nunca. Solo texto:
   * con botones, a un no-seguidor de Instagram Meta la rechaza y la consume igual.
   */
  async privateReply(input: {
    accountId: string;
    postId: string;
    commentId: string;
    text: string;
  }): Promise<{ messageId?: string }> {
    return request<{ messageId?: string }>(
      'POST',
      `/inbox/comments/${encodeURIComponent(input.postId)}/${encodeURIComponent(input.commentId)}/private-reply`,
      { body: { accountId: input.accountId, message: input.text } },
    );
  },

  // ---------- Templates de WhatsApp (viven en la WABA del cliente, en Meta) ----------

  async listTemplates(accountId: string): Promise<ZernioTemplate[]> {
    const res = await request<{ templates?: ZernioTemplate[] }>('GET', '/whatsapp/templates', {
      query: { accountId },
    });
    return res.templates ?? [];
  },

  /** Trae uno (incluye rejected_reason cuando Meta lo rechazó). */
  async getTemplate(accountId: string, name: string, language: string): Promise<ZernioTemplate> {
    const res = await request<{ template: ZernioTemplate }>(
      'GET',
      `/whatsapp/templates/${encodeURIComponent(name)}`,
      { query: { accountId, language } },
    );
    return res.template;
  },

  async createTemplate(input: {
    accountId: string;
    name: string;
    category: 'MARKETING' | 'UTILITY';
    language: string;
    components: Record<string, unknown>[];
  }): Promise<ZernioTemplate> {
    const res = await request<{ template: ZernioTemplate }>('POST', '/whatsapp/templates', {
      body: { ...input, parameter_format: 'POSITIONAL' },
    });
    return res.template;
  },

  /** Borra una variante (nombre + idioma). Meta no deja reusar el nombre por 30 días. */
  async deleteTemplate(accountId: string, name: string, language: string): Promise<void> {
    await request('DELETE', `/whatsapp/templates/${encodeURIComponent(name)}`, {
      query: { accountId, language },
    });
  },

  /** Template dentro de una conversación existente (fuera de la ventana de 24 h). */
  async sendTemplate(input: {
    conversationId: string;
    accountId: string;
    name: string;
    language: string;
    bodyParams: string[];
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const components = input.bodyParams.length
      ? [{ type: 'body', parameters: input.bodyParams.map((text) => ({ type: 'text', text })) }]
      : [];
    const res = await request<{ data?: { messageId?: string } }>(
      'POST',
      `/inbox/conversations/${encodeURIComponent(input.conversationId)}/messages`,
      {
        body: {
          accountId: input.accountId,
          template: { elements: [{ name: input.name, language: input.language, components }] },
        },
        headers: { 'Idempotency-Key': input.idempotencyKey ?? randomUUID() },
      },
    );
    return res.data ?? {};
  },

  /**
   * Baja un adjunto. Los de WhatsApp viven en la API de Zernio y piden el Bearer; los
   * de IG/FB/Telegram son CDN firmados sin auth. El Bearer se manda solo a zernio.com
   * para no filtrarle la key a un CDN ajeno.
   */
  async downloadMedia(url: string): Promise<{ bytes: Buffer; mime: string | null }> {
    const target = new URL(url, BASE_URL);
    const isZernio = target.hostname === 'zernio.com' || target.hostname.endsWith('.zernio.com');
    const res = await fetch(target, {
      headers: isZernio ? { Authorization: `Bearer ${apiKey()}` } : {},
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new ZernioApiError(`Zernio media → ${res.status}`, res.status, null);
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      mime: res.headers.get('content-type'),
    };
  },
};
