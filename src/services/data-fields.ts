// Motor de datos compartido: qué datos faltan y cuáles no tienen un valor válido. Ver
// docs/tipos-de-buddy-plan.md (fase 3).
//
// Función PURA, sin I/O, como el evaluador de casos (que la usa). La va a usar también Turnos
// para los datos del paciente. Los helpers de comparación (sameValue, toDate, …) viven acá
// porque definen cómo se lee un dato escrito a mano: un DNI con o sin puntos, una fecha
// 10/09/2026 o 2026-09-10.
import type { DataField } from '../schemas/data-fields';

export type DataFieldsEvaluation = {
  missing_data: { key: string; label: string; type: string; options?: string[]; hint?: string }[];
  invalid_data: { key: string; label: string; message: string }[];
};

/** Faltantes (solo los obligatorios) e inválidos, en el orden en que están definidos. */
export function evaluateDataFields(fields: DataField[], data: Record<string, unknown>): DataFieldsEvaluation {
  const out: DataFieldsEvaluation = { missing_data: [], invalid_data: [] };
  for (const field of fields) {
    const value = data[field.key];
    if (isEmpty(value)) {
      if (field.required) {
        out.missing_data.push({
          key: field.key,
          label: field.label,
          type: field.type,
          ...(field.options ? { options: field.options } : {}),
          ...(field.hint ? { hint: field.hint } : {}),
        });
      }
      continue;
    }
    const problem = validateValue(field, value);
    if (problem) out.invalid_data.push({ key: field.key, label: field.label, message: problem });
  }
  return out;
}

export function validateValue(field: DataField, value: unknown): string | null {
  switch (field.type) {
    case 'date':
      return toDate(value) == null ? 'No es una fecha válida' : null;
    case 'number':
      return toNumber(value) == null ? 'No es un número' : null;
    case 'boolean':
      return typeof value === 'boolean' ? null : 'Tiene que ser sí o no';
    case 'enum':
      return field.options?.some((o) => sameValue(value, o))
        ? null
        : `Tiene que ser uno de: ${field.options?.join(', ')}`;
    case 'string':
      return null;
  }
}

/**
 * Igualdad tolerante a cómo se escribe a mano o se lee de una foto: "AB 123 CD", "ab-123-cd" y
 * "AB123CD" son la misma patente; "12.345.678" y "12345678" el mismo documento.
 */
export function sameValue(a: unknown, b: unknown, type?: string): boolean {
  if (type === 'date') {
    const da = toDate(a);
    const db = toDate(b);
    return da != null && db != null && da.getTime() === db.getTime();
  }
  const na = toNumber(a);
  const nb = toNumber(b);
  if (type === 'number' && na != null && nb != null) return na === nb;
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  return normalize(a) === normalize(b);
}

export function normalize(value: unknown): string {
  return String(value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[\s.\-_/]/g, '');
}

export function isEmpty(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);
}

/** Acepta 1234.5, 1.234,5 y 1.234 (punto de miles, como se escribe acá). */
export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  let s = value.trim();
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Acepta ISO (2026-09-10) y el formato local (10/09/2026). Devuelve la fecha a medianoche UTC. */
export function toDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  let y: number, m: number, d: number;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (local) [y, m, d] = [Number(local[3]), Number(local[2]), Number(local[1])];
  else return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

export function formatDate(date: Date): string {
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${date.getUTCFullYear()}`;
}

export function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ');
  const date = toDate(value);
  return date ? formatDate(date) : String(value);
}
