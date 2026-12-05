// Fichas de clientes / pacientes (módulo "Fichas" de la agenda de Turnos). Ver
// docs/turnos-modulos-plan.md (fase 3) y la migración dashboard-tilegra/supabase/migrations/
// 20261205_client_records.sql.
//
// Una ficha por persona y por cuenta. Se reconoce a la persona:
// - por DNI, si la agenda lo pide (una ficha por DNI);
// - si no, por el chat + el nombre: desde un mismo WhatsApp pueden reservar varias personas (una
//   madre para sus hijos), así que un chat puede tener varias fichas.
//
// El Buddy solo LEE las fichas del mismo chat. Con un DNI desde otro número no se revela nada:
// se vuelven a pedir los datos y se suman a la misma ficha.
import { supabase } from '../lib/supabase';

import { mergeRecordData, normalizeDigits as normalizeDni, recordData, sameName } from './client-records-logic';

export type ClientRecord = {
  id: number;
  client_id: number;
  dni: string | null;
  name: string;
  data: Record<string, unknown>;
  chat_ids: string[];
  notes: string;
  last_appointment_at: string | null;
};

const COLUMNS = 'id, client_id, dni, name, data, chat_ids, notes, last_appointment_at';

export const clientRecordsService = {
  /** Fichas de las personas que reservaron desde este chat (las más recientes primero). */
  async forChat(clientId: number, chatId: string): Promise<ClientRecord[]> {
    const { data, error } = await supabase
      .from('client_records')
      .select(COLUMNS)
      .eq('client_id', clientId)
      .contains('chat_ids', [chatId])
      .order('last_appointment_at', { ascending: false, nullsFirst: false })
      .limit(5);
    if (error) throw new Error(`fichas: leer (${error.code})`);
    return (data ?? []) as ClientRecord[];
  },

  /**
   * Ficha de la persona que está reservando, para completar los datos que el modelo no mandó.
   * Solo si ya reservó desde ESTE chat: por DNI (y el chat en la ficha) o por nombre.
   */
  async matchForBooking(clientId: number, chatId: string, patient: Record<string, unknown>): Promise<ClientRecord | null> {
    const records = await this.forChat(clientId, chatId);
    const dni = patient.dni != null ? normalizeDni(String(patient.dni)) : '';
    if (dni) return records.find((r) => r.dni === dni) ?? null;
    const nombre = String(patient.nombre ?? '');
    return records.find((r) => sameName(r.name, nombre)) ?? null;
  },

  /** Crea o actualiza la ficha después de reservar. Devuelve su id. */
  async upsertFromBooking(
    clientId: number,
    chatId: string,
    patient: Record<string, unknown>,
    startAt: string,
  ): Promise<number> {
    const dni = patient.dni != null ? normalizeDni(String(patient.dni)) || null : null;
    const name = String(patient.nombre ?? '').trim();

    let existing: ClientRecord | null = null;
    if (dni) {
      const { data, error } = await supabase
        .from('client_records')
        .select(COLUMNS)
        .eq('client_id', clientId)
        .eq('dni', dni)
        .maybeSingle();
      if (error) throw new Error(`fichas: buscar por DNI (${error.code})`);
      existing = (data as ClientRecord | null) ?? null;
    } else {
      existing = (await this.forChat(clientId, chatId)).find((r) => r.dni === null && sameName(r.name, name)) ?? null;
    }

    const now = new Date().toISOString();
    if (existing) {
      const last = existing.last_appointment_at && existing.last_appointment_at > startAt ? existing.last_appointment_at : startAt;
      const { error } = await supabase
        .from('client_records')
        .update({
          name: name || existing.name,
          data: mergeRecordData(existing.data ?? {}, recordData(patient)),
          chat_ids: existing.chat_ids.includes(chatId) ? existing.chat_ids : [...existing.chat_ids, chatId],
          last_appointment_at: last,
          updated_at: now,
        })
        .eq('id', existing.id);
      if (error) throw new Error(`fichas: actualizar (${error.code})`);
      return existing.id;
    }

    const { data, error } = await supabase
      .from('client_records')
      .insert({
        client_id: clientId,
        dni,
        name,
        data: recordData(patient),
        chat_ids: [chatId],
        last_appointment_at: startAt,
      })
      .select('id')
      .single();
    if (error || !data) throw new Error(`fichas: crear (${error?.code ?? 'sin fila'})`);
    return data.id as number;
  },
};
