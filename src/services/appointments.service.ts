// Turnos: buscar horarios, reservar, listar, reprogramar y cancelar. Ver
// docs/tipos-de-buddy-plan.md (fase 4).
//
// Lo llaman las tools del Buddy de Turnos (vía appointments.route). Los turnos viven en el
// Google Calendar del consultorio (un calendario por profesional); la tabla `appointments` guarda
// solo los que reservó el Buddy, para poder gestionarlos y saber de quién son.
//
// Identificación de la persona (config.identity): DNI + el mismo chat en el que reservó, o solo el
// chat. Desde otro chat hace falta el código del turno ("T-4821") que se le da al reservar.
//
// Los mensajes de AppointmentError los lee el modelo y los explica al paciente: van en criollo y
// dicen qué hacer.
import { FastifyBaseLogger } from 'fastify';
import { randomInt } from 'node:crypto';
import { supabase } from '../lib/supabase';
import { safeErr } from '../lib/safe-error';
import { FIXED_PATIENT_KEYS, patientFields, type AppointmentConfig, type Professional, type Service } from '../schemas/appointment-config';
import { appointmentConfigService } from './appointment-config.service';
import { clientRecordsService } from './client-records.service';
import { fillFromRecord } from './client-records-logic';
import type { DataFieldsEvaluation } from './data-fields';
import { withAskedData } from './booking-routine';
import { cleanExtra, evaluatePatient, labelFromKey } from './patient-data';
import { googleCalendarService } from './google-calendar.service';
import {
  addDays,
  capPerDay,
  computeSlots,
  formatLocal,
  localParts,
  parseLocalDateTime,
  toLocalIso,
  zonedTimeToUtc,
  type Interval,
} from './appointment-slots';

export class AppointmentError extends Error {
  constructor(
    public code: 'not_configured' | 'invalid' | 'missing_data' | 'not_found' | 'unavailable' | 'calendar',
    message: string,
    public detail?: unknown,
  ) {
    super(message);
  }
}

type AppointmentRow = {
  id: number;
  client_id: number;
  agent_id: number;
  chat_id: string;
  code: string;
  professional_key: string;
  service_key: string;
  start_at: string;
  end_at: string;
  status: 'booked' | 'cancelled';
  patient_dni: string;
  patient_data: Record<string, unknown>;
  calendar_id: string;
  event_id: string | null;
};

export type RecordView = {
  nombre: string;
  datos: { key: string; label: string; value: string }[];
  ultimo_turno: string | null;
};

export type AppointmentView = {
  code: string;
  status: 'booked' | 'cancelled';
  service: string;
  professional: string;
  when: string; // "martes 15/12 10:30"
  start: string; // "2026-12-15T10:30" (hora del consultorio)
  patient: string;
};

/** Días que se miran por búsqueda: alcanza para ofrecer opciones sin una lista eterna. */
const SEARCH_DAYS = 7;
/**
 * Horarios por día y profesional. El tope es por DÍA: con uno para toda la semana, los primeros
 * dos días se lo llevaban entero y el Buddy decía que en los demás no había lugar.
 */
const MAX_SLOTS_PER_DAY = 16;

export const appointmentsService = {
  async search(input: {
    agentId: number;
    service: string;
    professional?: string | null;
    from?: string | null;
  }): Promise<{
    service: string;
    duration_minutes: number;
    from: string;
    to: string;
    options: { professional: string; professional_key: string; partial_days: string[]; slots: { start: string; when: string }[] }[];
  }> {
    const { config, clientId } = await loadAgent(input.agentId);
    const service = findService(config, input.service);
    const pros = input.professional ? [findProfessional(config, input.professional)] : activeProfessionals(config);

    const today = localParts(new Date(), config.timezone).date;
    const fromDate = input.from && /^\d{4}-\d{2}-\d{2}/.test(input.from) && input.from.slice(0, 10) > today
      ? input.from.slice(0, 10)
      : today;
    const toDate = addDays(fromDate, SEARCH_DAYS - 1);

    const options = await Promise.all(
      pros.map(async (p) => {
        const slots = await freeSlots(clientId, config, p, service, fromDate, SEARCH_DAYS);
        const shown = capPerDay(slots, MAX_SLOTS_PER_DAY, config.timezone);
        return {
          professional: p.label,
          professional_key: p.key,
          partial_days: shown.partialDays,
          slots: shown.slots.map((s) => ({
            start: toLocalIso(s, config.timezone),
            when: formatLocal(s, config.timezone),
          })),
        };
      }),
    );
    return { service: service.label, duration_minutes: service.duration_minutes, from: fromDate, to: toDate, options };
  },

  async book(
    input: {
      agentId: number;
      chatId: string;
      service: string;
      professional: string;
      start: string;
      patient: Record<string, unknown>;
      /** Datos que juntó una Rutina y que la agenda no define: se guardan sin validar. */
      extra?: Record<string, unknown>;
      /** Reserva de una Rutina: las claves que juntó. Solo se exige y valida eso (más el nombre). */
      asked?: string[];
    },
    log: FastifyBaseLogger,
  ): Promise<AppointmentView> {
    const { config: agenda, clientId } = await loadAgent(input.agentId);
    const config = input.asked ? withAskedData(agenda, input.asked) : agenda;
    const service = findService(config, input.service);
    const pro = findProfessional(config, input.professional);

    // Datos del paciente: el motor compartido dice qué falta o no es válido.
    const patient = cleanPatient(config, input.patient);
    // Módulo Fichas: si ya reservó desde este chat, lo que no mandó el modelo sale de su ficha.
    if (config.modules.records) {
      const rec = await clientRecordsService.matchForBooking(clientId, input.chatId, patient).catch((err) => {
        log.warn({ err: safeErr(err), agentId: input.agentId }, 'appointments: no se pudo leer la ficha');
        return null;
      });
      if (rec) Object.assign(patient, fillFromRecord(config, patient, rec));
    }
    const ev = evaluatePatient(config, patient);
    if (ev.missing_data.length || ev.invalid_data.length) {
      throw new AppointmentError('missing_data', describePending(ev), ev);
    }
    Object.assign(patient, cleanExtra(config, input.extra));

    const start = await assertFreeSlot(clientId, config, pro, service, input.start);
    const end = new Date(start.getTime() + service.duration_minutes * 60_000);
    const code = await newCode(input.agentId);

    let eventId: string | null = null;
    try {
      const event = await googleCalendarService.createEvent(clientId, pro.calendar_id, {
        summary: `${service.label} — ${String(patient.nombre)}`,
        description: eventDescription(config, code, patient),
        start: start.toISOString(),
        end: end.toISOString(),
        timezone: config.timezone,
      });
      eventId = (event.id as string | undefined) ?? null;
    } catch (err) {
      log.error({ err: safeErr(err), agentId: input.agentId }, 'appointments: no se pudo crear el evento');
      throw new AppointmentError('calendar', 'No pude anotar el turno en la agenda. Probá de nuevo en un rato.');
    }

    const { data, error } = await supabase
      .from('appointments')
      .insert({
        client_id: clientId,
        agent_id: input.agentId,
        chat_id: input.chatId,
        code,
        professional_key: pro.key,
        service_key: service.key,
        start_at: start.toISOString(),
        end_at: end.toISOString(),
        // Sin DNI (identificación por chat) la columna queda vacía.
        patient_dni: patient.dni != null ? normalizeDni(String(patient.dni)) : '',
        patient_data: patient,
        calendar_id: pro.calendar_id,
        event_id: eventId,
      })
      .select('*')
      .single();
    if (error || !data) {
      // El evento ya está en la agenda: sin la fila no se puede gestionar, así que se deshace.
      if (eventId) await googleCalendarService.deleteEvent(clientId, pro.calendar_id, eventId).catch(() => undefined);
      // Sin el detalle de Postgres: puede traer los valores de la fila (datos del paciente).
      throw new Error(`appointments: insert falló (${error?.code ?? 'sin fila'})`);
    }
    log.info({ agentId: input.agentId, code }, 'appointments: turno reservado');
    if (config.modules.records) {
      // La ficha es un extra: si falla, el turno igual queda reservado.
      try {
        const recordId = await clientRecordsService.upsertFromBooking(clientId, input.chatId, patient, start.toISOString());
        await supabase.from('appointments').update({ record_id: recordId }).eq('id', (data as AppointmentRow).id);
      } catch (err) {
        log.warn({ err: safeErr(err), agentId: input.agentId }, 'appointments: no se pudo guardar la ficha');
      }
    }
    return view(config, data as AppointmentRow);
  },

  /**
   * Módulo Fichas: los datos guardados de quienes reservaron desde ESTE chat, para no volver a
   * pedirlos. Nunca por DNI desde otro chat.
   */
  async records(input: { agentId: number; chatId: string }): Promise<RecordView[]> {
    const { config, clientId } = await loadAgent(input.agentId);
    if (!config.modules.records) return [];
    const recs = await clientRecordsService.forChat(clientId, input.chatId);
    const fields = patientFields(config);
    return recs.map((r) => {
      const values: Record<string, unknown> = { nombre: r.name, ...(r.dni ? { dni: r.dni } : {}), ...r.data };
      return {
        nombre: r.name,
        datos: [
          ...fields
            .filter((f) => values[f.key] != null && String(values[f.key]).trim() !== '')
            .map((f) => ({ key: f.key, label: f.label, value: String(values[f.key]) })),
          ...extraOf(config, r.data).map(([key, v]) => ({ key, label: labelFromKey(key), value: String(v) })),
        ],
        ultimo_turno: r.last_appointment_at ? formatLocal(new Date(r.last_appointment_at), config.timezone) : null,
      };
    });
  },

  /** Próximos turnos del paciente: mismo chat + DNI, o el código del turno. */
  async mine(input: { agentId: number; chatId: string; dni?: string | null; code?: string | null }): Promise<AppointmentView[]> {
    const { config } = await loadAgent(input.agentId);
    let query = supabase
      .from('appointments')
      .select('*')
      .eq('agent_id', input.agentId)
      .eq('status', 'booked')
      .gte('start_at', new Date().toISOString())
      .order('start_at');

    if (input.code) {
      query = query.eq('code', normalizeCode(input.code));
    } else if (config.identity === 'chat') {
      query = query.eq('chat_id', input.chatId);
    } else if (input.dni) {
      query = query.eq('patient_dni', normalizeDni(input.dni)).eq('chat_id', input.chatId);
    } else {
      throw new AppointmentError('invalid', 'Necesito el DNI (o el código del turno) para buscar los turnos.');
    }
    const { data, error } = await query.limit(10);
    if (error) throw error;
    return (data as AppointmentRow[]).map((r) => view(config, r));
  },

  async reschedule(
    input: { agentId: number; chatId: string; code: string; start: string },
    log: FastifyBaseLogger,
  ): Promise<AppointmentView> {
    const { config, clientId } = await loadAgent(input.agentId);
    const row = await findBooked(input.agentId, input.code);
    const service = findService(config, row.service_key);
    const pro = findProfessional(config, row.professional_key);

    const start = await assertFreeSlot(clientId, config, pro, service, input.start, row.event_id);
    const end = new Date(start.getTime() + service.duration_minutes * 60_000);

    try {
      if (row.event_id) {
        await googleCalendarService.updateEvent(clientId, row.calendar_id, row.event_id, {
          start: start.toISOString(),
          end: end.toISOString(),
          timezone: config.timezone,
        });
      }
    } catch (err) {
      log.error({ err: safeErr(err), code: row.code }, 'appointments: no se pudo mover el evento');
      throw new AppointmentError('calendar', 'No pude mover el turno en la agenda. Probá de nuevo en un rato.');
    }

    const { data, error } = await supabase
      .from('appointments')
      .update({ start_at: start.toISOString(), end_at: end.toISOString(), updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .select('*')
      .single();
    if (error || !data) throw error ?? new Error('appointments: update sin fila');
    log.info({ agentId: input.agentId, code: row.code }, 'appointments: turno reprogramado');
    return view(config, data as AppointmentRow);
  },

  async cancel(
    input: { agentId: number; code: string; reason?: string | null },
    log: FastifyBaseLogger,
  ): Promise<AppointmentView> {
    const { config, clientId } = await loadAgent(input.agentId);
    const row = await findBooked(input.agentId, input.code);
    try {
      if (row.event_id) await googleCalendarService.deleteEvent(clientId, row.calendar_id, row.event_id);
    } catch (err) {
      // 404/410: el consultorio ya lo borró a mano. Cualquier otra cosa: se avisa y no se marca.
      const status = (err as { code?: number })?.code;
      if (status !== 404 && status !== 410) {
        log.error({ err: safeErr(err), code: row.code }, 'appointments: no se pudo borrar el evento');
        throw new AppointmentError('calendar', 'No pude sacar el turno de la agenda. Probá de nuevo en un rato.');
      }
    }
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('appointments')
      .update({ status: 'cancelled', cancelled_at: now, updated_at: now, cancel_reason: input.reason ?? null })
      .eq('id', row.id)
      .select('*')
      .single();
    if (error || !data) throw error ?? new Error('appointments: update sin fila');
    log.info({ agentId: input.agentId, code: row.code }, 'appointments: turno cancelado');
    return view(config, data as AppointmentRow);
  },
};

// --- helpers -----------------------------------------------------------------------------------

async function loadAgent(agentId: number): Promise<{ config: AppointmentConfig; clientId: number }> {
  const [{ has_config, config }, { data: agent }] = await Promise.all([
    appointmentConfigService.effective(agentId),
    supabase.from('agent').select('kind, project:project_id(client_id)').eq('agent_id', agentId).maybeSingle(),
  ]);
  const project = (Array.isArray(agent?.project) ? agent?.project[0] : agent?.project) as { client_id?: number } | null;
  if (!agent || agent.kind !== 'appointments' || !has_config || !project?.client_id) {
    throw new AppointmentError('not_configured', 'La agenda de turnos no está configurada. Pasale la conversación a una persona.');
  }
  return { config, clientId: project.client_id };
}

function activeProfessionals(config: AppointmentConfig): Professional[] {
  return config.professionals.filter((p) => p.active);
}

function findService(config: AppointmentConfig, key: string): Service {
  const s = config.services.find((x) => x.active && (x.key === key || x.label.toLowerCase() === key.toLowerCase()));
  if (!s) {
    const valid = config.services.filter((x) => x.active).map((x) => x.key).join(', ');
    throw new AppointmentError('invalid', `No existe la prestación «${key}». Las que hay: ${valid}.`);
  }
  return s;
}

function findProfessional(config: AppointmentConfig, key: string): Professional {
  const p = activeProfessionals(config).find((x) => x.key === key || x.label.toLowerCase() === key.toLowerCase());
  if (!p) {
    const valid = activeProfessionals(config).map((x) => `${x.key} (${x.label})`).join(', ');
    throw new AppointmentError('invalid', `No existe el profesional «${key}». Los que hay: ${valid}.`);
  }
  return p;
}

/** Ocupados del calendario del profesional, como intervalos (los de día completo, en la zona del consultorio). */
async function busy(clientId: number, config: AppointmentConfig, pro: Professional, fromDate: string, days: number, excludeEventId?: string | null) {
  const tz = config.timezone;
  const timeMin = zonedTimeToUtc(fromDate, '00:00', tz);
  const timeMax = zonedTimeToUtc(addDays(fromDate, days), '00:00', tz);
  let events;
  try {
    events = await googleCalendarService.busyEvents(clientId, pro.calendar_id, timeMin, timeMax, excludeEventId);
  } catch {
    throw new AppointmentError('calendar', 'No pude leer la agenda. Probá de nuevo en un rato o pasale la conversación a una persona.');
  }
  return events
    .map((e): Interval | null => {
      const start = e.start.dateTime ? new Date(e.start.dateTime) : e.start.date ? zonedTimeToUtc(e.start.date, '00:00', tz) : null;
      const end = e.end.dateTime ? new Date(e.end.dateTime) : e.end.date ? zonedTimeToUtc(e.end.date, '00:00', tz) : null;
      return start && end ? { start, end } : null;
    })
    .filter((x): x is Interval => x !== null);
}

async function freeSlots(
  clientId: number,
  config: AppointmentConfig,
  pro: Professional,
  service: Service,
  fromDate: string,
  days: number,
  excludeEventId?: string | null,
): Promise<Date[]> {
  return computeSlots({
    professional: pro,
    durationMinutes: service.duration_minutes,
    fromDate,
    days,
    now: new Date(),
    minNoticeHours: config.rules.min_notice_hours,
    maxDaysAhead: config.rules.max_days_ahead,
    tz: config.timezone,
    busy: await busy(clientId, config, pro, fromDate, days, excludeEventId),
  });
}

/** El horario pedido tiene que ser uno de los que se ofrecen: dentro de atención y libre AHORA. */
async function assertFreeSlot(
  clientId: number,
  config: AppointmentConfig,
  pro: Professional,
  service: Service,
  startText: string,
  excludeEventId?: string | null,
): Promise<Date> {
  const start = parseLocalDateTime(startText, config.timezone);
  if (!start) throw new AppointmentError('invalid', 'El horario tiene que venir como AAAA-MM-DDTHH:MM (hora local).');
  const day = localParts(start, config.timezone).date;
  const slots = await freeSlots(clientId, config, pro, service, day, 1, excludeEventId);
  if (!slots.some((s) => s.getTime() === start.getTime())) {
    const others = slots.slice(0, 4).map((s) => `${formatLocal(s, config.timezone)} (${toLocalIso(s, config.timezone)})`);
    throw new AppointmentError(
      'unavailable',
      `Ese horario no está disponible con ${pro.label}.` +
        (others.length ? ` Ese día quedan: ${others.join(', ')}.` : ' Ese día no quedan turnos: buscá otro día con buscar_turnos.'),
    );
  }
  return start;
}

async function findBooked(agentId: number, code: string): Promise<AppointmentRow> {
  const { data, error } = await supabase
    .from('appointments')
    .select('*')
    .eq('agent_id', agentId)
    .eq('code', normalizeCode(code))
    .eq('status', 'booked')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new AppointmentError('not_found', `No encuentro un turno activo con el código ${code}. Buscalo con mis_turnos.`);
  return data as AppointmentRow;
}

/** Solo las claves definidas, valores simples y recortados. Lo vacío no cuenta como dato. */
function cleanPatient(config: AppointmentConfig, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of patientFields(config)) {
    const v = raw?.[f.key];
    if (v == null) continue;
    if (typeof v === 'string') {
      if (v.trim()) out[f.key] = v.trim();
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[f.key] = v;
    }
  }
  return out;
}

function describePending(ev: DataFieldsEvaluation): string {
  const parts: string[] = [];
  if (ev.missing_data.length) parts.push('Faltan datos: ' + ev.missing_data.map((m) => `${m.label} (clave ${m.key}${m.options ? `, una de: ${m.options.join(', ')}` : ''}${m.hint ? `; ${m.hint}` : ''})`).join('; ') + '.');
  if (ev.invalid_data.length) parts.push('Datos a corregir: ' + ev.invalid_data.map((m) => `${m.label}: ${m.message}`).join('; ') + '.');
  return parts.join(' ') + ' Pedíselos y volvé a llamar a reservar_turno.';
}

/** Los datos guardados que no son de la agenda (los juntó una Rutina). */
function extraOf(config: AppointmentConfig, data: Record<string, unknown>): [string, unknown][] {
  const known = new Set<string>([...FIXED_PATIENT_KEYS, ...patientFields(config).map((f) => f.key)]);
  return Object.entries(data).filter(([k, v]) => !known.has(k) && v != null && String(v).trim() !== '');
}

function eventDescription(config: AppointmentConfig, code: string, patient: Record<string, unknown>): string {
  const lines = [`Código: ${code}`];
  for (const f of patientFields(config)) {
    if (patient[f.key] != null) lines.push(`${f.label}: ${String(patient[f.key])}`);
  }
  for (const [key, value] of extraOf(config, patient)) lines.push(`${labelFromKey(key)}: ${String(value)}`);
  lines.push('', 'Turno reservado por el Buddy de Tilegra.');
  return lines.join('\n');
}

function view(config: AppointmentConfig, r: AppointmentRow): AppointmentView {
  const start = new Date(r.start_at);
  return {
    code: r.code,
    status: r.status,
    service: config.services.find((s) => s.key === r.service_key)?.label ?? r.service_key,
    professional: config.professionals.find((p) => p.key === r.professional_key)?.label ?? r.professional_key,
    when: formatLocal(start, config.timezone),
    start: toLocalIso(start, config.timezone),
    patient: String(r.patient_data?.nombre ?? ''),
  };
}

export function normalizeDni(v: string): string {
  return v.replace(/\D/g, '');
}

function normalizeCode(v: string): string {
  const digits = v.replace(/\D/g, '');
  return `T-${digits}`;
}

async function newCode(agentId: number): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = `T-${randomInt(1000, 100000)}`;
    const { count } = await supabase
      .from('appointments')
      .select('id', { count: 'exact', head: true })
      .eq('agent_id', agentId)
      .eq('code', code);
    if (!count) return code;
  }
  return `T-${Date.now().toString().slice(-7)}`;
}
