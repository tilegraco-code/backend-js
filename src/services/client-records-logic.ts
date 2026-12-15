// Lógica pura de las fichas (sin base de datos), para poder testearla. Ver
// client-records.service.ts y docs/turnos-modulos-plan.md (fase 3).
import { patientFields, type AppointmentConfig } from '../schemas/appointment-config';
import { isEmpty, sameValue } from './data-fields';
import { COVERAGE_DETAIL_KEYS } from './patient-data';

/** ¿La persona cambió de cobertura? El plan y el afiliado de la anterior ya no valen. */
function coverageChanged(prev: unknown, next: unknown): boolean {
  return !isEmpty(prev) && !isEmpty(next) && !sameValue(prev, next);
}

export const normalizeDigits = (v: string): string => v.replace(/\D/g, '');

export function sameName(a: string, b: string): boolean {
  const n = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  return n(a) !== '' && n(a) === n(b);
}

/** Datos de la reserva → lo que va en la ficha (sin nombre ni DNI, que tienen su columna). */
export function recordData(patient: Record<string, unknown>): Record<string, unknown> {
  const { nombre: _n, dni: _d, ...rest } = patient;
  return rest;
}

/** Ficha existente + datos nuevos: lo nuevo pisa, lo vacío no borra lo que había. */
export function mergeRecordData(prev: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const out = { ...prev };
  if (coverageChanged(prev.cobertura, next.cobertura)) for (const k of COVERAGE_DETAIL_KEYS) delete out[k];
  for (const [k, v] of Object.entries(next)) {
    if (v == null || (typeof v === 'string' && !v.trim())) continue;
    out[k] = v;
  }
  return out;
}

/** Datos que faltan en la reserva y están en la ficha (solo claves de la agenda actual). */
export function fillFromRecord(
  config: AppointmentConfig,
  patient: Record<string, unknown>,
  rec: { name: string; dni: string | null; data: Record<string, unknown> },
): Record<string, unknown> {
  const known: Record<string, unknown> = { nombre: rec.name || undefined, dni: rec.dni ?? undefined, ...rec.data };
  const out: Record<string, unknown> = {};
  for (const f of patientFields(config)) {
    if (patient[f.key] != null) continue;
    if (COVERAGE_DETAIL_KEYS.includes(f.key) && coverageChanged(rec.data.cobertura, patient.cobertura)) continue;
    const v = known[f.key];
    if (v == null || (typeof v === 'string' && !v.trim())) continue;
    // Una cobertura que el negocio ya no acepta no se completa sola: se vuelve a preguntar.
    if (f.type === 'enum' && f.options && !f.options.includes(String(v))) continue;
    out[f.key] = v;
  }
  return out;
}

