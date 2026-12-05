// Datos que un Buddy le pide al cliente: nombre, DNI, patente, cobertura… Ver
// docs/tipos-de-buddy-plan.md (fase 3, "motor de datos compartido").
//
// Nacieron con los casos (docs/documentos-y-casos-plan.md) y se separaron para que otros tipos
// de Buddy los reusen: Turnos pide los datos del paciente con el mismo esquema, el mismo editor
// en el dashboard y la misma evaluación (src/services/data-fields.ts).
import { z } from 'zod';

export const KEY = /^[a-z][a-z0-9_]{0,49}$/;
export const keySchema = z.string().regex(KEY, 'Solo minúsculas, números y guión bajo; empieza con letra');

/** Referencia a un dato: "data.patente". La usan las condiciones de los casos. */
export const DATA_REF = /^data\.([a-z][a-z0-9_]{0,49})$/;

export const fieldTypeSchema = z.enum(['string', 'date', 'number', 'boolean', 'enum']);
export type FieldType = z.infer<typeof fieldTypeSchema>;

export const dataFieldSchema = z
  .object({
    key: keySchema,
    label: z.string().min(1),
    type: fieldTypeSchema.default('string'),
    options: z.array(z.string().min(1)).min(1).optional(),
    required: z.boolean().default(true),
    hint: z.string().optional(),
  })
  .refine((f) => f.type !== 'enum' || (f.options?.length ?? 0) > 0, {
    message: 'Un dato de tipo opciones necesita al menos una opción',
    path: ['options'],
  });
export type DataField = z.infer<typeof dataFieldSchema>;

/** Lista de datos a pedir: sin claves repetidas. */
export const dataFieldsSchema = z.array(dataFieldSchema).superRefine((fields, ctx) => {
  const keys = new Set<string>();
  fields.forEach((f, i) => {
    if (keys.has(f.key)) ctx.addIssue({ code: 'custom', message: `Dato repetido: ${f.key}`, path: [i, 'key'] });
    keys.add(f.key);
  });
});
