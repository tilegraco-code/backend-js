// Lectura y guardado de la agenda de un Buddy de Turnos (tab "Agenda" del dashboard).
// Ver docs/tipos-de-buddy-plan.md (fase 4) y src/schemas/appointment-config.ts.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import {
  appointmentConfigSchema,
  coverageOptions,
  isOperational,
  patientFields,
  type AppointmentConfig,
} from '../schemas/appointment-config';
import { refreshAgentRuntimeCache } from './agent-runtime.service';

/** Agenda vacía para un Buddy que todavía no configuró nada. */
export const EMPTY_APPOINTMENT_CONFIG: AppointmentConfig = appointmentConfigSchema.parse({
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
    const { has_config, config } = await this.get(agentId);
    if (!has_config || !isOperational(config)) return null;
    return {
      timezone: config.timezone,
      professionals: config.professionals
        .filter((p) => p.active)
        .map((p) => ({ key: p.key, label: p.label, specialty: p.specialty ?? null })),
      services: config.services
        .filter((s) => s.active)
        .map((s) => ({ key: s.key, label: s.label, duration_minutes: s.duration_minutes, description: s.description ?? null })),
      coverage: coverageOptions(config),
      accepts_documents: config.accepts_documents,
      privacy_notice: config.privacy_notice,
      patient_fields: patientFields(config).map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        ...(f.options ? { options: f.options } : {}),
      })),
    };
  },
};

export type RuntimeAppointments = {
  timezone: string;
  professionals: { key: string; label: string; specialty: string | null }[];
  services: { key: string; label: string; duration_minutes: number; description: string | null }[];
  coverage: string[];
  accepts_documents: boolean;
  privacy_notice: string;
  patient_fields: { key: string; label: string; type: string; required: boolean; options?: string[] }[];
};
