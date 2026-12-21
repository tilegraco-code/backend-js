// Cliente HTTP de bajo nivel para MercadoLibre. Sin estado: recibe el access_token
// ya resuelto (de eso se ocupa mercadolibre.service). Patrón getCreds() igual que
// tiendanube-api.service.ts / evolution-api.service.ts.
import type {
  MercadolibreActionGuide,
  MercadolibreConversation,
  MercadolibreItem,
  MercadolibreItemSearch,
  MercadolibreMessage,
  MercadolibreBulkEntry,
  MercadolibreOrder,
  MercadolibrePack,
  MercadolibrePaymentMethod,
  MercadolibreQuestion,
  MercadolibreShipment,
  MercadolibreShippingOptions,
  MercadolibreTokenResponse,
  MercadolibreUser,
} from '../types/mercadolibre';

const API_BASE = 'https://api.mercadolibre.com';
const TOKEN_URL = `${API_BASE}/oauth/token`;

/** Tope duro de ML para un mensaje del vendedor. Excederlo es un 400. */
export const MAX_MESSAGE_LENGTH = 350;

/** Tope de ML para la respuesta a una pregunta de una publicación. */
export const MAX_ANSWER_LENGTH = 2000;

/**
 * Destinatario por defecto cuando no hay ningún entrante del que deducirlo.
 *
 * Desde el 02/02/2026 ML intermedia las conversaciones con Agentes de IA: el
 * `to.user_id` deja de ser el comprador real y pasa a ser el agente del país. Está
 * anunciado para MLB y MLC, pero la tabla publicada ya incluye a MLA, así que
 * asumimos que va a alcanzar a todos.
 *
 * Esto es SOLO un fallback. El camino normal es responderle a quien nos escribió
 * (el `from.user_id` del último entrante), que funciona igual antes y después de
 * la migración sin que tengamos que saber en qué lado estamos.
 */
const AGENT_USER_ID_BY_SITE: Record<string, string> = {
  MLA: '3037674934',
  MLB: '3037675074',
  MLC: '3020819166',
  MCO: '3037204123',
  MLM: '3037204279',
  MLU: '3037204685',
};

export function agentUserIdForSite(siteId: string | null | undefined): string | null {
  if (!siteId) return null;
  return AGENT_USER_ID_BY_SITE[siteId.toUpperCase()] ?? null;
}

/**
 * Error de la API con el `cause` de ML preservado. Los callers ramifican por
 * `cause` (p.ej. blocked_by_conversation_started_by_seller → reintentar por el
 * action guide), no por el texto del mensaje.
 */
export class MercadolibreApiError extends Error {
  readonly status: number;
  readonly cause: string | null;
  readonly body: string;

  constructor(status: number, body: string, message: string) {
    super(message);
    this.name = 'MercadolibreApiError';
    this.status = status;
    this.body = body;
    this.cause = extractCause(body);
  }
}

/** ML pone el código de error ya sea en `cause`, en `error` o en `message`. */
function extractCause(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { cause?: unknown; error?: unknown; message?: unknown };
    for (const key of ['cause', 'error', 'message'] as const) {
      const value = parsed[key];
      if (typeof value === 'string' && value.includes('_')) return value;
    }
  } catch {
    /* body no-JSON */
  }
  return null;
}

function getCreds(): { appId: string; clientSecret: string; redirectUri: string } {
  const appId = process.env.MERCADOLIBRE_APP_ID;
  const clientSecret = process.env.MERCADOLIBRE_CLIENT_SECRET;
  const redirectUri = process.env.MERCADOLIBRE_REDIRECT_URI;
  if (!appId || !clientSecret || !redirectUri) {
    throw new Error(
      'MERCADOLIBRE_APP_ID, MERCADOLIBRE_CLIENT_SECRET y/o MERCADOLIBRE_REDIRECT_URI no configuradas',
    );
  }
  return { appId, clientSecret, redirectUri };
}

async function tokenRequest(body: URLSearchParams): Promise<MercadolibreTokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new MercadolibreApiError(res.status, text, `MercadoLibre oauth/token ${res.status}`);
  }
  return JSON.parse(text) as MercadolibreTokenResponse;
}

/** GET contra la API con el token del vendedor. */
async function get<T>(path: string, token: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, accept: 'application/json', ...headers },
  });

  const text = await res.text();
  if (!res.ok) {
    throw new MercadolibreApiError(res.status, text, `MercadoLibre GET ${path} ${res.status}`);
  }
  return JSON.parse(text) as T;
}

async function post<T>(path: string, token: string, payload: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new MercadolibreApiError(res.status, text, `MercadoLibre POST ${path} ${res.status}`);
  }
  return JSON.parse(text) as T;
}

export const mercadolibreApiService = {
  /** Intercambia el authorization code por el primer par access/refresh. */
  async exchangeCode(code: string): Promise<MercadolibreTokenResponse> {
    const { appId, clientSecret, redirectUri } = getCreds();
    return tokenRequest(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: appId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    );
  },

  /**
   * Renueva el access_token. OJO: el refresh_token es de un solo uso — esta
   * llamada lo invalida y devuelve uno nuevo que HAY que persistir. Serializar
   * las llamadas concurrentes es responsabilidad del caller.
   */
  async refreshToken(refreshToken: string): Promise<MercadolibreTokenResponse> {
    const { appId, clientSecret } = getCreds();
    return tokenRequest(
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: appId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      }),
    );
  },

  async fetchMe(token: string): Promise<MercadolibreUser> {
    return get<MercadolibreUser>('/users/me', token);
  },

  async fetchOrder(orderId: number | string, token: string): Promise<MercadolibreOrder> {
    return get<MercadolibreOrder>(`/orders/${orderId}`, token);
  },

  /** Una pregunta por id. `api_version=4` es la forma vigente (from solo con id). */
  async fetchQuestion(questionId: number | string, token: string): Promise<MercadolibreQuestion> {
    return get<MercadolibreQuestion>(`/questions/${questionId}?api_version=4`, token);
  },

  /**
   * Preguntas SIN responder de un vendedor, más nuevas primero. Lo usa el polling de
   * respaldo para las notificaciones que ML no logró entregarnos.
   */
  async searchUnansweredQuestions(
    sellerId: number | string,
    token: string,
    limit = 50,
  ): Promise<MercadolibreQuestion[]> {
    const params = new URLSearchParams({
      seller_id: String(sellerId),
      status: 'UNANSWERED',
      api_version: '4',
      sort_fields: 'date_created',
      sort_types: 'DESC',
      limit: String(limit),
    });
    const res = await get<{ questions?: MercadolibreQuestion[] }>(`/questions/search?${params}`, token);
    return res.questions ?? [];
  },

  /**
   * Publica la respuesta a una pregunta. Solo funciona con la pregunta en
   * UNANSWERED: si el vendedor la contestó desde ML mientras el agente pensaba,
   * ML responde 400 y el caller lo trata como "ya respondida".
   */
  async postAnswer(questionId: number | string, token: string, text: string): Promise<unknown> {
    return post<unknown>('/answers', token, { question_id: Number(questionId), text });
  },

  async fetchItem(itemId: string, token: string): Promise<MercadolibreItem> {
    return get<MercadolibreItem>(`/items/${encodeURIComponent(itemId)}`, token);
  },

  /** Descripción larga de la publicación. Muchas no tienen: el caller tolera el 404. */
  async fetchItemDescription(itemId: string, token: string): Promise<string | null> {
    const d = await get<{ plain_text?: string }>(
      `/items/${encodeURIComponent(itemId)}/description`,
      token,
    );
    return d.plain_text?.trim() || null;
  },

  /**
   * Publicaciones del vendedor (solo ids). `q` filtra por texto del título.
   * NOTE: el filtro `q` sale de la doc de "Ítems y búsquedas" del vendedor; sin verificar
   * contra una cuenta real.
   */
  async searchSellerItems(
    sellerId: number | string,
    token: string,
    opts: { query?: string; limit: number; offset?: number },
  ): Promise<MercadolibreItemSearch> {
    const params = new URLSearchParams({ status: 'active', limit: String(opts.limit) });
    if (opts.query) params.set('q', opts.query);
    if (opts.offset) params.set('offset', String(opts.offset));
    return get<MercadolibreItemSearch>(`/users/${sellerId}/items/search?${params}`, token);
  },

  /**
   * Varias publicaciones en una llamada (hasta 20 ids). Reemplaza a `/items?ids=`, que ML
   * dio de baja (403 "Resource deprecated"; fecha límite de migración 25/10/2026).
   */
  async fetchItems(ids: string[], token: string): Promise<MercadolibreBulkEntry[]> {
    if (ids.length === 0) return [];
    const params = new URLSearchParams({ ids: ids.slice(0, 20).join(',') });
    const entries = await get<MercadolibreBulkEntry[]>(`/items/bulk?${params}`, token);
    // Sin esto, otro cambio de formato de ML se leería como "la tienda no tiene productos".
    if (!Array.isArray(entries) || entries.some((e) => typeof e?.status_code !== 'number')) {
      throw new Error('MercadoLibre /items/bulk respondió en un formato inesperado');
    }
    return entries;
  },

  /** Costo y plazo de envío de una publicación a un código postal. */
  async fetchShippingOptions(
    itemId: string,
    zipCode: string,
    token: string,
  ): Promise<MercadolibreShippingOptions> {
    const params = new URLSearchParams({ zip_code: zipCode });
    return get<MercadolibreShippingOptions>(
      `/items/${encodeURIComponent(itemId)}/shipping_options?${params}`,
      token,
    );
  },

  async fetchPack(packId: number | string, token: string): Promise<MercadolibrePack> {
    return get<MercadolibrePack>(`/packs/${packId}`, token);
  },

  /** `x-format-new` porque el formato viejo de /shipments está deprecado. */
  async fetchShipment(shipmentId: number | string, token: string): Promise<MercadolibreShipment> {
    return get<MercadolibreShipment>(`/shipments/${shipmentId}`, token, { 'x-format-new': 'true' });
  },

  /**
   * Facturas cargadas en una venta. Se direcciona por pack (o por la orden si no hay
   * carrito), igual que la mensajería. Necesita el permiso de facturación de la app.
   */
  async fetchFiscalDocuments(packOrOrderId: number | string, token: string): Promise<unknown> {
    return get<unknown>(`/packs/${packOrOrderId}/fiscal_documents`, token);
  },

  /** Medios de pago del país (no son por vendedor: ML cobra por todos). */
  async fetchPaymentMethods(siteId: string, token: string): Promise<MercadolibrePaymentMethod[]> {
    return get<MercadolibrePaymentMethod[]>(`/sites/${encodeURIComponent(siteId)}/payment_methods`, token);
  },

  /** Perfil público de un usuario: lo usamos solo por el nickname del comprador. */
  async fetchUser(userId: number | string, token: string): Promise<MercadolibreUser> {
    return get<MercadolibreUser>(`/users/${userId}`, token);
  },

  /**
   * Un mensaje por id. El `resource` de la notificación del tópico `messages` es
   * el id crudo (a veces con "/messages/" adelante) — normalizamos en el caller.
   *
   * OJO con la forma de la respuesta: ML documenta DOS y devuelve la segunda.
   * El formato viejo era el mensaje plano; el actual lo envuelve en
   * `{ paging, conversation_status, messages: [...] }`, igual que la consulta de
   * una conversación entera. Devolvemos siempre el mensaje plano para que los
   * callers no tengan que saber en cuál de las dos está la API hoy.
   */
  /**
   * Baja el binario de un adjunto de un mensaje post-venta.
   *
   * NO usa el helper `get`: ese parsea JSON y acá vuelve el archivo crudo.
   *
   * NOTE: sin verificar contra un payload real. Los docs de mensajería de ML no son
   * accesibles sin sesión, así que el path y los query params salen de la doc pública de
   * global selling. Si falla, el error queda en el log y el mensaje se procesa igual como
   * texto: un adjunto que no se pudo bajar nunca tumba la conversación.
   */
  async fetchAttachment(attachmentId: string, siteId: string, token: string): Promise<Buffer> {
    const path =
      `/messages/attachments/${encodeURIComponent(attachmentId)}` +
      `?tag=post_sale&site_id=${encodeURIComponent(siteId)}`;

    const res = await fetch(`${API_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new MercadolibreApiError(res.status, errText, `MercadoLibre GET ${path} ${res.status}`);
    }

    return Buffer.from(await res.arrayBuffer());
  },

  async fetchMessage(messageId: string, token: string): Promise<MercadolibreMessage> {
    const raw = await get<MercadolibreMessage & MercadolibreConversation>(
      `/messages/${encodeURIComponent(messageId)}?tag=post_sale`,
      token,
    );

    if (Array.isArray(raw?.messages)) {
      const lista = raw.messages;
      const match = lista.find((m) => (m.id ?? m.message_id) === messageId) ?? lista[0];
      if (!match) {
        throw new Error(`MercadoLibre devolvió una lista vacía para el mensaje ${messageId}`);
      }
      return match;
    }

    return raw;
  },

  /**
   * Conversación completa de un pack. `mark_as_read=false` porque leemos por
   * nuestra cuenta: marcar leído es decisión del dashboard, no un efecto colateral.
   */
  async fetchConversation(
    packId: string,
    sellerId: string,
    token: string,
  ): Promise<MercadolibreConversation> {
    return get<MercadolibreConversation>(
      `/messages/packs/${packId}/sellers/${sellerId}?tag=post_sale&mark_as_read=false`,
      token,
    );
  },

  /**
   * Opciones disponibles para que el VENDEDOR inicie la conversación.
   *
   * Un 400 con cause `blocked_by_excepted_case` no es un fallo: significa que esta
   * orden está exceptuada del action guide y puede usar la mensajería normal. Lo
   * devolvemos como dato en vez de tirar, porque cambia el camino de envío.
   */
  async fetchActionGuide(packId: string, token: string): Promise<MercadolibreActionGuide> {
    try {
      return await get<MercadolibreActionGuide>(
        `/messages/action_guide/packs/${packId}?tag=post_sale`,
        token,
      );
    } catch (err) {
      if (err instanceof MercadolibreApiError && err.status === 400 && err.cause) {
        return { cause: err.cause, status_code: 400 };
      }
      throw err;
    }
  },

  /**
   * Primer mensaje de una conversación que arranca el vendedor. Es el ÚNICO
   * camino: el POST normal a /messages/packs/… responde
   * `blocked_by_conversation_started_by_seller` mientras el comprador no haya escrito.
   *
   * `option_id: 'OTHER'` es el texto libre (350 chars). Un 200 NO garantiza entrega:
   * hay que mirar `message_moderation.status`, que puede venir `rejected`.
   */
  async sendActionGuideMessage(
    packId: string,
    token: string,
    text: string,
  ): Promise<MercadolibreMessage> {
    return post<MercadolibreMessage>(
      `/messages/action_guide/packs/${packId}/option?tag=post_sale`,
      token,
      { option_id: 'OTHER', text },
    );
  },

  /**
   * Mensaje en una conversación ya iniciada por el comprador.
   *
   * `toUserId` sale del `from.user_id` del último entrante, no del comprador de la
   * orden: si ML está intermediando con su Agente de IA, el destinatario es el
   * agente y mandarle al comprador real rebota con `Receiver does not belong to order`.
   */
  async sendPackMessage(
    packId: string,
    sellerId: string,
    toUserId: string,
    token: string,
    text: string,
  ): Promise<MercadolibreMessage> {
    return post<MercadolibreMessage>(
      `/messages/packs/${packId}/sellers/${sellerId}?tag=post_sale`,
      token,
      {
        from: { user_id: sellerId },
        to: { user_id: toUserId },
        text,
      },
    );
  },
};
