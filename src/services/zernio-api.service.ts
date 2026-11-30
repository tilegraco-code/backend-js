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
   * URL de alta de WhatsApp (Embedded Signup de Meta). `business_app` = coexistencia:
   * el número sigue funcionando en la app WhatsApp Business del cliente.
   */
  async getWhatsappConnectUrl(input: { profileId: string; redirectUrl: string }): Promise<string> {
    const res = await request<{ authUrl: string }>('GET', '/connect/whatsapp', {
      query: {
        profileId: input.profileId,
        redirect_url: input.redirectUrl,
        onboarding: 'business_app',
      },
    });
    return res.authUrl;
  },

  /** Respuesta de texto en una conversación existente. */
  async sendMessage(input: {
    conversationId: string;
    accountId: string;
    text: string;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string; conversationId?: string }> {
    const res = await request<{ data?: { messageId?: string; conversationId?: string } }>(
      'POST',
      `/inbox/conversations/${encodeURIComponent(input.conversationId)}/messages`,
      {
        body: { accountId: input.accountId, message: input.text },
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
