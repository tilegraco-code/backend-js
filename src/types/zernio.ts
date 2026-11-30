// Tipos de la API y los webhooks de Zernio (https://docs.zernio.com).
//
// Las docs dan el schema de cada evento pero no un ejemplo completo, así que todo
// es opcional y el código tolera campos ausentes. Ver docs/zernio-canal-plan.md.

export type ZernioPlatform =
  | 'whatsapp'
  | 'instagram'
  | 'facebook'
  | 'telegram'
  | 'sms'
  | 'rcs'
  | 'twitter'
  | 'bluesky'
  | 'reddit'
  | 'slack'
  | 'tiktok'
  | 'imessage'
  | 'line'
  | 'wechat'
  | string;

export type ZernioAttachment = {
  type?: 'image' | 'video' | 'file' | 'sticker' | 'audio' | 'share' | string | null;
  originalType?: string | null;
  mimeType?: string | null;
  /** WhatsApp: GET /v1/whatsapp/media/{id}, requiere el Bearer. IG/FB/Telegram: CDN firmado. */
  url?: string | null;
  name?: string | null;
  filename?: string | null;
};

export type ZernioSender = {
  id?: string | null;
  contactId?: string | null;
  name?: string | null;
  username?: string | null;
  picture?: string | null;
  /** E.164. */
  phoneNumber?: string | null;
  whatsappUsername?: string | null;
};

export type ZernioMessage = {
  id?: string;
  conversationId?: string;
  platform?: ZernioPlatform;
  platformMessageId?: string | null;
  direction?: 'incoming' | 'outgoing';
  text?: string | null;
  attachments?: ZernioAttachment[] | null;
  sender?: ZernioSender | null;
  sentAt?: string | null;
  /** Solo en message.sent: human | api | broadcast | sequence | workflow | … | null. */
  sentVia?: string | null;
  /** Solo WhatsApp en message.sent: whatsapp_business_app | cloud_api | meta_business_agent. */
  source?: string | null;
};

// Verificado contra payloads reales (2026-11-30): no viene foto del participante.
export type ZernioConversation = {
  id?: string;
  platformConversationId?: string | null;
  participantId?: string | null;
  participantName?: string | null;
  participantUsername?: string | null;
  participantPicture?: string | null;
  contactId?: string | null;
  [key: string]: unknown;
};

export type ZernioAccountRef = {
  accountId?: string;
  profileId?: string;
  platform?: ZernioPlatform;
  username?: string | null;
  displayName?: string | null;
  disconnectionType?: 'intentional' | 'unintentional' | null;
  reason?: string | null;
  reasonCode?: string | null;
  reconnected?: boolean | null;
};

export type ZernioWebhookPayload = {
  id?: string;
  event?: string;
  timestamp?: string;
  test?: boolean;
  profiles?: { profileId?: string; externalId?: string | null }[] | null;
  message?: ZernioMessage | null;
  conversation?: ZernioConversation | null;
  account?: ZernioAccountRef | null;
  metadata?: Record<string, unknown> | null;
  error?: { code?: string | number; title?: string; message?: string } | null;
};
