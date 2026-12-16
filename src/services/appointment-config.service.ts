// Lectura y guardado de la agenda de un Buddy de Turnos (tab "Agenda" del dashboard).
// Ver docs/tipos-de-buddy-plan.md (fase 4) y src/schemas/appointment-config.ts.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import {
  appointmentConfigSchema,
  coverageOptions,
  isOperational,
  isSensitive,
  patientFields,
  VOCABULARY,
  type AppointmentConfig,
} from '../schemas/appointment-config';
import { routineDefinitionSchema } from '../schemas/routine';
import { refreshAgentRuntimeCache } from './agent-runtime.service';
import { applyBookingRoutines, booksAppointments } from './booking-routine';

/** Agenda vacía para un Buddy que todavía no configuró nada. */
export const EMPTY_APPOINTMENT_CONFIG: AppointmentConfig = appointmentConfigSchema.parse({
  // Una agenda nueva arranca como consultorio con los módulos de salud: es lo más cuidadoso.
  // El dashboard la cambia con el selector de rubro.
  template: 'health',
  identity: 'dni',
  modules: { coverage: true, documents: true, privacy: true, records: false },
  professionals: [],
  services: [],
  coverage: { accepts_private: true, insurers: [] },
  patient_fields: [],
  rules: {},
});

export const appointmentConfigService = {
  async get(agentId: number): Promise<{ has_config: boolean; config: AppointmentConfig }> {
    const { data, error } = await supabase
      .from('agent_appointment_settings')
      .select('config')
      .eq('agent_id', agentId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return { has_config: false, config: EMPTY_APPOINTMENT_CONFIG };
    // Lo guardado ya pasó la validación; si el esquema cambió y no parsea, se arranca de cero en
    // vez de romper la pantalla (el dashboard lo va a volver a guardar entero).
    const parsed = appointmentConfigSchema.safeParse(data.config);
    return { has_config: true, config: parsed.success ? parsed.data : EMPTY_APPOINTMENT_CONFIG };
  },

  /**
   * La agenda con la que se trabaja: si hay una rutina prendida que reserva, los datos que se piden
   * salen de ella (ver booking-routine.ts). `get` devuelve lo guardado, para editarlo.
   */
  async effective(agentId: number): Promise<{ has_config: boolean; config: AppointmentConfig; booked_by_routine: boolean }> {
    const [saved, { data, error }] = await Promise.all([
      this.get(agentId),
      supabase.from('agent_routines').select('definition').eq('agent_id', agentId).eq('enabled', true),
    ]);
    if (error) throw error;
    const defs = (data ?? []).flatMap((r) => {
      const parsed = routineDefinitionSchema.safeParse(r.definition);
      return parsed.success ? [parsed.data] : [];
    });
    return { ...saved, config: applyBookingRoutines(saved.config, defs), booked_by_routine: defs.some(booksAppointments) };
  },

  async save(
    agentId: number,
    input: unknown,
    log: FastifyBaseLogger,
  ): Promise<{ ok: true; config: AppointmentConfig } | { ok: false; issues: { path: (string | number)[]; message: string }[] }> {
    const parsed = appointmentConfigSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) };
    }
    const config = parsed.data;
    const { error } = await supabase
      .from('agent_appointment_settings')
      .upsert({ agent_id: agentId, config, updated_at: new Date().toISOString() }, { onConflict: 'agent_id' });
    if (error) throw error;

    log.info(
      { agentId, professionals: config.professionals.length, services: config.services.length },
      'appointment-config: guardada',
    );
    // El runtime cachea la config del agente: sin esto las tools tardarían el TTL en cambiar.
    await refreshAgentRuntimeCache(agentId, log);
    return { ok: true, config };
  },

  /**
   * Lo que recibe el runtime (dentro de /agents/:id/runtime-config) para armar las tools y su
   * descripción: solo lo que el modelo necesita para hablar con el paciente. Los calendarios y
   * horarios no viajan: los resuelve backend-js al buscar y reservar. null = no hay agenda
   * utilizable y el runtime no adjunta las tools de turnos.
   */
  async forRuntime(agentId: number): Promise<RuntimeAppointments | null> {
    const { has_config, config, booked_by_routine } = await this.effective(agentId);
    if (!has_config || !isOperational(config)) return null;
    return {
      template: config.template,
      vocabulary: VOCABULARY[config.template],
      identity: config.identity,
      booked_by_routine,
      modules: config.modules,
      // Los archivos del chat se guardan sin que el modelo los lea (agente-tilegra/app/attachments.py).
      sealed: isSensitive(config),
      timezone: config.timezone,
      professionals: config.professionals
        .filter((p) => p.active)
        .map((p) => ({ key: p.key, label: p.label, specialty: p.specialty ?? null })),
      services: config.services
        .filter((s) => s.active)
        .map((s) => ({ key: s.key, label: s.label, duration_minutes: s.duration_minutes, description: s.description ?? null })),
      coverage: coverageOptions(config),
      accepts_documents: config.modules.documents && config.accepts_documents,
      // null = el módulo de privacidad está apagado y el Buddy no da el aviso.
      privacy_notice: config.modules.privacy ? config.privacy_notice : null,
      patient_fields: patientFields(config).map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        ...(f.options ? { options: f.options } : {}),
        ...(f.hint ? { hint: f.hint } : {}),
      })),
    };
  },
};

export type RuntimeAppointments = {
  template: AppointmentConfig['template'];
  vocabulary: { client: string; clients: string; provider: string; business: string };
  identity: AppointmentConfig['identity'];
  /** Hay una rutina que reserva: en la charla el Buddy no reserva ni pide datos. */
  booked_by_routine: boolean;
  modules: AppointmentConfig['modules'];
  sealed: boolean;
  timezone: string;
  professionals: { key: string; label: string; specialty: string | null }[];
  services: { key: string; label: string; duration_minutes: number; description: string | null }[];
  coverage: string[];
  accepts_documents: boolean;
  privacy_notice: string | null;
  patient_fields: { key: string; label: string; type: string; required: boolean; options?: string[]; hint?: string }[];
};
