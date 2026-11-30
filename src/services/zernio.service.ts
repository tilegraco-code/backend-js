// Conexión de canales vía Zernio ("WhatsApp Oficial"). Ver docs/zernio-canal-plan.md.
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { getOwnerEmail } from '../lib/owner-email';
import { sendCapiEvent } from './meta-capi.service';
import { accountProfileId, zernioApiService } from './zernio-api.service';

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
    case 'twitter':
      return 'TWITTER';
    default:
      return (platform ?? 'UNKNOWN').toUpperCase();
  }
}

export class ZernioConnectError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export const zernioService = {
  /**
   * Profile de Zernio donde conectar un WhatsApp nuevo del cliente.
   *
   * Zernio admite un solo WhatsApp por profile, así que se reusa el primero del
   * cliente que no tenga uno conectado y, si no hay, se crea otro. Que la fuente de
   * verdad sea Zernio (y no nuestras filas) evita profiles "ocupados" por inboxes
   * que ya se borraron.
   */
  async profileForNewWhatsapp(clientId: number): Promise<string> {
    const { data: rows, error } = await supabase
      .from('zernio_profiles')
      .select('profile_id')
      .eq('client_id', clientId)
      .order('created_at', { ascending: true });
    if (error) throw error;

    for (const row of rows ?? []) {
      const accounts = await zernioApiService.listAccounts(row.profile_id, 'whatsapp');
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
      account.displayName ?? account.phoneNumber ?? account.username ?? `WhatsApp ${accountId.slice(-4)}`;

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
