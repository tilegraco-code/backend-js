// Reglas de los datos de la persona que dependen unos de otros (cobertura, plan y afiliado).
// Función pura, sobre el motor de datos compartido (data-fields.ts).
import { FIXED_PATIENT_KEYS, PARTICULAR, patientFields, type AppointmentConfig } from '../schemas/appointment-config';
import { KEY } from '../schemas/data-fields';
import { evaluateDataFields, isEmpty, normalize, sameValue, type DataFieldsEvaluation } from './data-fields';

/** Datos que solo valen para la cobertura con la que se dieron. */
export const COVERAGE_DETAIL_KEYS: readonly string[] = ['plan_cobertura', 'numero_afiliado'];

/** Un número más corto que esto es casi seguro el plan (210, 310), no el de la credencial. */
const MIN_AFFILIATE_LENGTH = 5;

/** Qué falta o no es válido para reservar. */
export function evaluatePatient(config: AppointmentConfig, patient: Record<string, unknown>): DataFieldsEvaluation {
  const isPrivate = !isEmpty(patient.cobertura) && sameValue(patient.cobertura, PARTICULAR);
  const fields = patientFields(config).filter((f) => !(isPrivate && COVERAGE_DETAIL_KEYS.includes(f.key)));
  const ev = evaluateDataFields(fields, patient);

  const affiliate = fields.find((f) => f.key === 'numero_afiliado');
  const value = patient.numero_afiliado;
  if (affiliate && !isEmpty(value)) {
    const isPlan = !isEmpty(patient.plan_cobertura) && sameValue(value, patient.plan_cobertura);
    if (isPlan || normalize(value).length < MIN_AFFILIATE_LENGTH) {
      ev.invalid_data.push({
        key: affiliate.key,
        label: affiliate.label,
        message: `«${String(value)}» parece el plan. Guardalo en plan_cobertura y pedile el número que figura en la credencial`,
      });
    }
  }

  // El DNI es texto para el motor genérico; acá se exige que sea un DNI.
  if (config.identity === 'dni' && !isEmpty(patient.dni) && !/^\d{7,8}$/.test(String(patient.dni).replace(/\D/g, ''))) {
    ev.invalid_data.push({ key: 'dni', label: 'DNI', message: 'Tiene que ser un número de DNI (7 u 8 cifras)' });
  }
  return ev;
}

const MAX_EXTRA = 20;

/**
 * Datos que juntó una Rutina y que la agenda no define (ej. fecha_de_nacimiento): se guardan igual
 * en el turno y la ficha. Los fijos no entran por acá: esos se validan.
 */
export function cleanExtra(config: AppointmentConfig, raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const known = new Set<string>([...FIXED_PATIENT_KEYS, ...patientFields(config).map((f) => f.key)]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (known.has(key) || !KEY.test(key) || isEmpty(value) || Object.keys(out).length >= MAX_EXTRA) continue;
    if (typeof value === 'string') out[key] = value.trim().slice(0, 500);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Etiqueta de un dato que no está en la agenda: "fecha_de_nacimiento" → "Fecha de nacimiento". */
export function labelFromKey(key: string): string {
  const s = key.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
