// Conexión de canales vía Zernio ("WhatsApp Oficial"). Ver docs/zernio-canal-plan.md.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { getOwnerEmail } from '../lib/owner-email';
import { sendCapiEvent } from './meta-capi.service';
import { accountProfileId, zernioApiService, type ZernioConnectPlatform } from './zernio-api.service';

/** Plataforma de Zernio → `provider` de `unipile_inboxes` / `unipile_chats`. */
export function providerFromPlatform(platform: string | null | undefined): string {
  switch ((platform ?? '').toLowerCase()) {
    case 'whatsapp':
      return 'WHATSAPP';
    case 'instagram':
      return 'INSTAGRAM';
    case 'facebook':
      return 'MESSENGER';
    case 'telegram':
      return 'TELEGRAM';
    case 'tiktok':
      return 'TIKTOK';
    case 'twitter':
      return 'TWITTER';
    default:
      return (platform ?? 'UNKNOWN').toUpperCase();
  }
}

export type ZernioInboxHealth =
  | { inbox_id: number; ok: false }
  | {
      inbox_id: number;
      ok: true;
      /** true = Meta no deja iniciar conversaciones (típicamente, sin medio de pago). */
      send_blocked: boolean;
      block_reasons: string[];
      block_solution: string | null;
      /** GREEN | YELLOW | RED | UNKNOWN */
      quality_rating: string | null;
      /** TIER_250 | TIER_1K | TIER_10K | TIER_100K | TIER_UNLIMITED */
      messaging_tier: string | null;
      is_coexistence: boolean | null;
      waba_id: string | null;
      checked_at: string | null;
    };

/** provider de unipile_inboxes → plataforma de Zernio que se puede conectar. */
export function platformFromProvider(provider: string | null | undefined): ZernioConnectPlatform | null {
  switch (provider) {
    case 'WHATSAPP':
      return 'whatsapp';
    case 'INSTAGRAM':
      return 'instagram';
    case 'MESSENGER':
      return 'facebook';
    case 'TIKTOK':
      return 'tiktok';
    default:
      return null;
  }
}

export class ZernioConnectError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export const zernioService = {
  /**
   * Profile de Zernio donde conectar una cuenta nueva del cliente.
   *
   * Zernio admite una sola cuenta de cada plataforma por profile (para WhatsApp lo
   * documenta: one_whatsapp_per_profile), así que se reusa el primero del cliente que
   * no tenga una de esa plataforma y, si no hay, se crea otro. Que la fuente de verdad
   * sea Zernio (y no nuestras filas) evita profiles "ocupados" por inboxes borrados.
   */
  async profileForNewAccount(clientId: number, platform: ZernioConnectPlatform): Promise<string> {
    const { data: rows, error } = await supabase
      .from('zernio_profiles')
      .select('profile_id')
      .eq('client_id', clientId)
      .order('created_at', { ascending: true });
    if (error) throw error;

    for (const row of rows ?? []) {
      const accounts = await zernioApiService.listAccounts(row.profile_id, platform);
      if (accounts.length === 0) return row.profile_id;
    }

    // El name es único por equipo en Zernio; el sufijo evita choques entre profiles
    // del mismo cliente.
    const suffix = randomUUID().slice(0, 8);
    const profile = await zernioApiService.createProfile({
      name: `tilegra-${clientId}-${suffix}`,
      externalId: `tilegra:${clientId}:${suffix}`,
    });

    const { error: insertError } = await supabase
      .from('zernio_profiles')
      .insert({ profile_id: profile._id, client_id: clientId });
    if (insertError) throw insertError;

    return profile._id;
  },

  /**
   * Datos para reconectar un canal caído en el lugar (mismo accountId e historial):
   * el profile donde vive la cuenta y su plataforma. Null si el inbox no es de este
   * cliente o no es de Zernio.
   */
  async reconnectTarget(
    clientId: number,
    inboxId: number,
  ): Promise<{ profileId: string; accountId: string; platform: ZernioConnectPlatform } | null> {
    const { data: inbox } = await supabase
      .from('unipile_inboxes')
      .select('account_id, source, provider')
      .eq('id', inboxId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (!inbox || inbox.source !== 'zernio' || !inbox.account_id) return null;

    const platform = platformFromProvider(inbox.provider);
    if (!platform) return null;

    const account = await zernioApiService.getAccount(inbox.account_id);
    const profileId = accountProfileId(account);
    if (!profileId) return null;
    // El profile tiene que ser de este cliente (misma regla que en el callback).
    const { data: owned } = await supabase
      .from('zernio_profiles')
      .select('profile_id')
      .eq('profile_id', profileId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (!owned) return null;
    return { profileId, accountId: inbox.account_id, platform };
  },

  /**
   * Cierra el alta: valida que la cuenta sea de un profile de este cliente y crea (o
   * reactiva) el inbox. El redirect de vuelta trae accountId/profileId en la query, y
   * esa query la puede armar cualquiera: por eso se confirma contra la API.
   */
  async finalizeConnection(
    input: { clientId: number; accountId: string; profileId: string },
    log: FastifyBaseLogger,
  ): Promise<void> {
    const { clientId, accountId, profileId } = input;

    const { data: owned } = await supabase
      .from('zernio_profiles')
      .select('profile_id')
      .eq('profile_id', profileId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (!owned) throw new ZernioConnectError('profile_not_owned');

    const account = await zernioApiService.getAccount(accountId);
    if (accountProfileId(account) !== profileId) {
      throw new ZernioConnectError('account_profile_mismatch');
    }

    const provider = providerFromPlatform(account.platform);
    const displayName =
      account.displayName ?? account.phoneNumber ?? account.username ?? `${provider} ${accountId.slice(-4)}`;

    const { data: existing } = await supabase
      .from('unipile_inboxes')
      .select('id')
      .eq('client_id', clientId)
      .eq('account_id', accountId)
      .maybeSingle();

    const now = new Date().toISOString();
    const { error } = await supabase.from('unipile_inboxes').upsert(
      {
        client_id: clientId,
        account_id: accountId,
        source: 'zernio',
        provider,
        display_name: displayName,
        account_status: 'connected',
        // Igual que Unipile/Evolution: conectado pero sin Buddy asignado todavía.
        ...(existing ? {} : { status: 'inactive' }),
        // Reconectar después de un corte levanta la suspensión.
        suspended: false,
        suspended_reason: null,
        suspended_at: null,
        updated_at: now,
      },
      { onConflict: 'client_id,account_id' },
    );
    if (error) throw error;

    log.info({ clientId, accountId, provider, reconnect: !!existing }, 'zernio: canal conectado');

    if (!existing) {
      void (async () => {
        const email = await getOwnerEmail(clientId, log);
        await sendCapiEvent(
          {
            eventName: 'inbox_connected',
            eventId: randomUUID(),
            actionSource: 'system_generated',
            customData: { channel: provider },
            user: { email: email ?? undefined, externalId: clientId },
          },
          log,
        );
      })().catch((err) => log.error({ err, clientId }, 'inbox_connected CAPI falló'));
    }
  },

  /**
   * Estado de cada WhatsApp Oficial del cliente según Meta: si puede iniciar
   * conversaciones (medio de pago de la WABA), calidad del número y límite diario.
   * Se consulta en vivo: Zernio lo refresca solo y así no hay que guardarlo.
   */
  async inboxHealth(clientId: number, log: FastifyBaseLogger): Promise<ZernioInboxHealth[]> {
    const { data, error } = await supabase
      .from('unipile_inboxes')
      .select('id, account_id')
      .eq('client_id', clientId)
      .eq('source', 'zernio')
      .not('suspended', 'is', true);
    if (error) throw error;

    const rows = (data ?? []).filter((r) => r.account_id);
    return Promise.all(
      rows.map(async (r): Promise<ZernioInboxHealth> => {
        try {
          const account = await zernioApiService.getAccount(r.account_id as string);
          const m = account.metadata ?? {};
          return {
            inbox_id: r.id,
            ok: true,
            send_blocked: m.metaSendBlocked === true,
            block_reasons: m.metaSendBlockReasons ?? [],
            block_solution: m.metaSendBlockSolution ?? null,
            quality_rating: m.qualityRating ?? null,
            messaging_tier: m.messagingLimitTier ?? null,
            is_coexistence: m.isCoexistence ?? null,
            waba_id: m.wabaId ?? null,
            checked_at: m.metaSendBlockCheckedAt ?? null,
          };
        } catch (err) {
          log.warn({ err, inboxId: r.id }, 'zernio: no se pudo leer el estado de la cuenta');
          return { inbox_id: r.id, ok: false };
        }
      }),
    );
  },

  /** Borra un inbox de Zernio a pedido del dashboard: cuenta en Zernio + fila. */
  async deleteInbox(clientId: number, inboxId: number, log: FastifyBaseLogger): Promise<boolean> {
    const { data: inbox, error } = await supabase
      .from('unipile_inboxes')
      .select('id, account_id, source')
      .eq('id', inboxId)
      .eq('client_id', clientId)
      .maybeSingle();
    if (error) throw error;
    if (!inbox || inbox.source !== 'zernio') return false;

    if (inbox.account_id) {
      await zernioApiService.deleteAccount(inbox.account_id).catch((err) => {
        // La fila se borra igual: una cuenta huérfana en Zernio se limpia a mano, un
        // inbox que no se puede borrar del dashboard es peor.
        log.error({ err, inboxId }, 'zernio: no se pudo borrar la cuenta en Zernio');
      });
    }

    const { error: delError } = await supabase.from('unipile_inboxes').delete().eq('id', inboxId);
    if (delError) throw delError;
    return true;
  },
};
