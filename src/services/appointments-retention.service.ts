// Retención de Turnos: borra los datos del paciente y sus archivos pasado el plazo que define el
// consultorio (agenda.retention_days, 90 días por defecto). Ver docs/tipos-de-buddy-plan.md (4c).
//
// Qué se borra, por cada turno cuyo fin quedó más atrás que el plazo:
//   - en `appointments`: patient_data y patient_dni (queda el turno sin datos de la persona);
//   - en `chat_documents` del chat del turno: las filas de archivos recibidos antes del plazo y,
//     en Storage, cada archivo que ya no use ninguna otra fila (la ingesta comparte un mismo
//     archivo entre chats del cliente, ver attachment-ingest.findStoredCopy).
//
// Qué NO se toca: el evento en el Google Calendar del consultorio (es su agenda y su registro) ni
// el historial de la conversación, que sigue la política general de chats.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { safeErr } from '../lib/safe-error';
import { appointmentConfigSchema } from '../schemas/appointment-config';

const BUCKET = 'chat-attachments';
const DAY_MS = 86_400_000;

export type RetentionResult = { agents: number; appointments: number; documents: number; files: number };

export async function runAppointmentsRetention(log: FastifyBaseLogger, now = new Date()): Promise<RetentionResult> {
  const result: RetentionResult = { agents: 0, appointments: 0, documents: 0, files: 0 };
  const { data: settings, error } = await supabase.from('agent_appointment_settings').select('agent_id, config');
  if (error) throw new Error(`retención: no se pudo leer las agendas (${error.code})`);

  for (const s of settings ?? []) {
    const parsed = appointmentConfigSchema.safeParse(s.config);
    // El borrado es parte del módulo "Documentos y borrado": sin él, los turnos quedan como los
    // dejó el negocio. Una agenda que no parsea igual borra con el plazo por defecto.
    if (parsed.success && !parsed.data.modules.documents) continue;
    const days = parsed.success ? parsed.data.retention_days : 90;
    const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
    try {
      const r = await purgeAgent(s.agent_id as number, cutoff, log);
      if (r.appointments || r.documents) result.agents++;
      result.appointments += r.appointments;
      result.documents += r.documents;
      result.files += r.files;
    } catch (err) {
      log.error({ err: safeErr(err), agentId: s.agent_id }, 'retención de turnos: falló un agente');
    }
  }
  if (result.appointments || result.documents) log.info(result, 'retención de turnos: datos borrados');
  return result;
}

async function purgeAgent(agentId: number, cutoff: string, log: FastifyBaseLogger) {
  // 1. Turnos vencidos todavía con datos.
  const { data: vencidos, error } = await supabase
    .from('appointments')
    .select('id, client_id, chat_id')
    .eq('agent_id', agentId)
    .is('purged_at', null)
    .lt('end_at', cutoff)
    .limit(500);
  if (error) throw new Error(`select turnos (${error.code})`);
  if (!vencidos?.length) return { appointments: 0, documents: 0, files: 0 };

  const now = new Date().toISOString();
  const { error: upErr } = await supabase
    .from('appointments')
    .update({ patient_data: {}, patient_dni: '', purged_at: now, updated_at: now })
    .in('id', vencidos.map((v) => v.id));
  if (upErr) throw new Error(`borrar datos (${upErr.code})`);

  // 2. Archivos de esos chats recibidos antes del plazo. Si el chat tiene un turno más nuevo, lo
  //    que mandó después sigue hasta que venza ese turno.
  let documents = 0;
  let files = 0;
  const porCliente = new Map<number, Set<string>>();
  for (const v of vencidos) {
    const set = porCliente.get(v.client_id as number) ?? new Set<string>();
    set.add(v.chat_id as string);
    porCliente.set(v.client_id as number, set);
  }
  for (const [clientId, chats] of porCliente) {
    const { data: docs, error: dErr } = await supabase
      .from('chat_documents')
      .select('id, storage_path')
      .eq('client_id', clientId)
      .in('chat_id', [...chats])
      .lt('created_at', cutoff);
    if (dErr) throw new Error(`select archivos (${dErr.code})`);
    if (!docs?.length) continue;

    const { error: delErr } = await supabase.from('chat_documents').delete().in('id', docs.map((d) => d.id));
    if (delErr) throw new Error(`borrar archivos (${delErr.code})`);
    documents += docs.length;

    // Un archivo de Storage se borra solo si ya no lo usa ninguna fila.
    const paths = [...new Set(docs.map((d) => d.storage_path as string))];
    const huerfanos: string[] = [];
    for (const path of paths) {
      const { count } = await supabase
        .from('chat_documents')
        .select('id', { count: 'exact', head: true })
        .eq('storage_path', path);
      if (!count) huerfanos.push(path);
    }
    if (huerfanos.length) {
      const { error: stErr } = await supabase.storage.from(BUCKET).remove(huerfanos);
      if (stErr) log.error({ err: safeErr(stErr), agentId }, 'retención de turnos: no se pudieron borrar archivos de Storage');
      else files += huerfanos.length;
    }
  }
  return { appointments: vencidos.length, documents, files };
}
