// Configuración de la agenda de un Buddy de Turnos (tab "Agenda" del dashboard). Ver
// docs/tipos-de-buddy-plan.md (fase 4).
//
// Se guarda entera como un JSON (agent_appointment_settings.config) y se valida acá: el dashboard
// no puede guardar algo que después rompa el cálculo de horarios o una reserva.
import { z } from 'zod';
import { KEY, dataFieldsSchema, type DataField } from './data-fields';

const keySchema = z.string().regex(KEY, 'Clave inválida');

export const DEFAULT_PRIVACY_NOTICE =
  'Para darte el turno te voy a pedir algunos datos. Los usamos solo para gestionar tu turno con el consultorio y se borran después de la consulta.';
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const intervalSchema = z
  .object({
    from: z.string().regex(HHMM, 'Hora inválida (HH:MM)'),
    to: z.string().regex(HHMM, 'Hora inválida (HH:MM)'),
  })
  .refine((i) => i.from < i.to, { message: 'El horario termina antes de empezar', path: ['to'] });

const daySchema = z
  .array(intervalSchema)
  .max(4)
  .default([])
  .superRefine((ivs, ctx) => {
    const sorted = [...ivs].sort((a, b) => a.from.localeCompare(b.from));
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].from < sorted[i - 1].to) ctx.addIssue({ code: 'custom', message: 'Hay horarios superpuestos' });
    }
  });

export const scheduleSchema = z.object(
  Object.fromEntries(WEEKDAYS.map((d) => [d, daySchema])) as Record<Weekday, typeof daySchema>,
);
export type Schedule = z.infer<typeof scheduleSchema>;

export const professionalSchema = z.object({
  key: keySchema,
  label: z.string().trim().min(1, 'El profesional necesita un nombre'),
  specialty: z.string().trim().max(100).optional(),
  // "primary" (el calendario principal de la cuenta conectada) o el id de otro calendario.
  calendar_id: z.string().trim().min(1, 'Falta el calendario del profesional'),
  active: z.boolean().default(true),
  schedule: scheduleSchema,
});
export type Professional = z.infer<typeof professionalSchema>;

export const serviceSchema = z.object({
  key: keySchema,
  label: z.string().trim().min(1, 'La prestación necesita un nombre'),
  duration_minutes: z.number().int().min(5).max(480),
  description: z.string().trim().max(300).optional(),
  active: z.boolean().default(true),
});
export type Service = z.infer<typeof serviceSchema>;

/** Datos del paciente que se piden siempre: el Buddy los necesita para reservar e identificar. */
export const FIXED_PATIENT_KEYS = ['nombre', 'dni', 'cobertura', 'numero_afiliado'] as const;

export const appointmentConfigSchema = z
  .object({
    timezone: z.string().default('America/Argentina/Buenos_Aires'),
    professionals: z.array(professionalSchema).max(30),
    services: z.array(serviceSchema).max(50),
    coverage: z.object({
      accepts_private: z.boolean().default(true),
      insurers: z.array(z.string().trim().min(1)).max(100).default([]),
    }),
    // Datos EXTRA que pide el consultorio (además de nombre, DNI y cobertura).
    patient_fields: dataFieldsSchema.default([]),
    // "El paciente puede mandar órdenes y estudios para el médico". Con o sin esto, el Buddy NUNCA
    // ve el contenido de los archivos de un chat de Turnos (modo "guardar sin leer", ver
    // agente-tilegra/app/attachments.py): solo cambia qué le dice al paciente.
    accepts_documents: z.boolean().default(false),
    // Aviso que el Buddy da ANTES de pedir el primer dato del paciente (consentimiento informado,
    // Ley 25.326). Lo puede ajustar el consultorio.
    privacy_notice: z.string().trim().min(10).max(400).default(DEFAULT_PRIVACY_NOTICE),
    // Días después del turno en que se borran los datos del paciente y sus archivos.
    retention_days: z.number().int().min(7).max(3650).default(90),
    rules: z.object({
      min_notice_hours: z.number().int().min(0).max(168).default(2),
      max_days_ahead: z.number().int().min(1).max(180).default(30),
    }),
  })
  .superRefine((c, ctx) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: c.timezone });
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Zona horaria inválida', path: ['timezone'] });
    }
    const dup = (items: { key: string }[], path: string, what: string) => {
      const seen = new Set<string>();
      items.forEach((it, i) => {
        if (seen.has(it.key)) ctx.addIssue({ code: 'custom', message: `${what} repetido`, path: [path, i, 'key'] });
        seen.add(it.key);
      });
    };
    dup(c.professionals, 'professionals', 'Profesional');
    dup(c.services, 'services', 'Prestación');
    if (c.patient_fields.length > 20) {
      ctx.addIssue({ code: 'custom', message: 'Como máximo 20 datos extra', path: ['patient_fields'] });
    }
    c.patient_fields.forEach((f, i) => {
      if ((FIXED_PATIENT_KEYS as readonly string[]).includes(f.key)) {
        ctx.addIssue({ code: 'custom', message: `«${f.label}» ya se pide siempre`, path: ['patient_fields', i, 'key'] });
      }
    });
    if (!c.coverage.accepts_private && c.coverage.insurers.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'Elegí al menos una cobertura o aceptá pacientes particulares', path: ['coverage'] });
    }
  });
export type AppointmentConfig = z.infer<typeof appointmentConfigSchema>;

export const PARTICULAR = 'Particular';

/** Coberturas que se aceptan, tal como se le ofrecen al paciente. */
export function coverageOptions(c: AppointmentConfig): string[] {
  return [...c.coverage.insurers, ...(c.coverage.accepts_private ? [PARTICULAR] : [])];
}

/**
 * Todos los datos que se le piden al paciente: los fijos y los extra del consultorio. Es una
 * lista del motor de datos compartido (src/services/data-fields.ts), así que se evalúa igual que
 * los datos de un caso.
 */
export function patientFields(c: AppointmentConfig): DataField[] {
  const fixed: DataField[] = [
    { key: 'nombre', label: 'Nombre y apellido', type: 'string', required: true },
    { key: 'dni', label: 'DNI', type: 'string', required: true },
  ];
  const options = coverageOptions(c);
  // Solo particular → no hace falta preguntar.
  if (c.coverage.insurers.length > 0) {
    fixed.push({ key: 'cobertura', label: 'Cobertura (obra social o prepaga)', type: 'enum', options, required: true });
    fixed.push({ key: 'numero_afiliado', label: 'Número de afiliado', type: 'string', required: false });
  }
  return [...fixed, ...c.patient_fields];
}

/** ¿Alcanza para dar turnos? Sin esto el runtime no recibe las tools. */
export function isOperational(c: AppointmentConfig): boolean {
  return c.professionals.some((p) => p.active) && c.services.some((s) => s.active);
}
