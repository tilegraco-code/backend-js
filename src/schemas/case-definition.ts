// Esquema de la definición de un tipo de caso. Ver docs/documentos-y-casos-plan.md.
//
// Un solo esquema para todo el sistema: el dashboard valida contra él antes de guardar
// (exportado como JSON Schema) y backend-js antes de evaluar. El runtime nunca lee la
// definición: recibe la evaluación ya calculada.
//
// Los operadores son un set CERRADO a propósito. Una configuración no puede romper el
// evaluador y cada falla se puede explicar en una frase.
//
// Los DATOS que se le piden al cliente (dataFieldSchema) no son exclusivos de los casos: viven
// en ./data-fields.ts para que otros tipos de Buddy (Turnos) los reusen. Ver
// docs/tipos-de-buddy-plan.md.
import { z } from 'zod';
import { DATA_REF, KEY, dataFieldsSchema, fieldTypeSchema, keySchema } from './data-fields';

export { DATA_REF, fieldTypeSchema, dataFieldSchema } from './data-fields';
export type { FieldType, DataField } from './data-fields';

/** Condición sobre los datos del caso. Decide si un requisito aplica. */
export const conditionSchema = z.object({
  field: z.string().regex(DATA_REF, 'La condición tiene que referir a un dato: data.<clave>'),
  op: z.enum(['equals', 'not_equals', 'in', 'exists']),
  value: z.unknown().optional(),
});
export type Condition = z.infer<typeof conditionSchema>;

/** Validación de un dato extraído del documento, contra un literal o un dato del caso. */
export const checkSchema = z.object({
  field: keySchema,
  op: z.enum(['equals', 'not_equals', 'after', 'before', 'exists', 'in']),
  value: z.unknown().optional(),
  /** Mensaje para el cliente cuando falla. Si no viene, se arma uno. */
  message: z.string().optional(),
});
export type Check = z.infer<typeof checkSchema>;

export const documentRequirementSchema = z.object({
  type: z.string().regex(KEY, 'Elegí qué documento se pide'),
  label: z.string().min(1).optional(),
  hint: z.string().optional(),
  min: z.number().int().min(1).max(20).default(1),
  when: z.array(conditionSchema).default([]),
  checks: z.array(checkSchema).default([]),
});
export type DocumentRequirement = z.infer<typeof documentRequirementSchema>;

export const caseDefinitionSchema = z
  .object({
    data: dataFieldsSchema.default([]),
    documents: z.array(documentRequirementSchema).default([]),
  })
  .superRefine((def, ctx) => {
    // Los repetidos ya los marca dataFieldsSchema; acá solo hacen falta las claves.
    const keys = new Set(def.data.map((f) => f.key));

    const checkRef = (value: unknown, path: (string | number)[]) => {
      if (typeof value !== 'string') return;
      const m = DATA_REF.exec(value);
      if (m && !keys.has(m[1])) {
        ctx.addIssue({ code: 'custom', message: `No existe el dato ${m[1]}`, path });
      }
    };

    def.documents.forEach((d, i) => {
      d.when.forEach((c, j) => {
        checkRef(c.field, ['documents', i, 'when', j, 'field']);
        if (c.op !== 'exists' && c.value === undefined) {
          ctx.addIssue({ code: 'custom', message: 'La condición necesita value', path: ['documents', i, 'when', j, 'value'] });
        }
        if (c.op === 'in' && !Array.isArray(c.value)) {
          ctx.addIssue({ code: 'custom', message: 'El operador in necesita una lista', path: ['documents', i, 'when', j, 'value'] });
        }
      });
      d.checks.forEach((c, j) => {
        checkRef(c.value, ['documents', i, 'checks', j, 'value']);
        if (c.op !== 'exists' && c.value === undefined) {
          ctx.addIssue({ code: 'custom', message: 'El check necesita value', path: ['documents', i, 'checks', j, 'value'] });
        }
        if (c.op === 'in' && !Array.isArray(c.value)) {
          ctx.addIssue({ code: 'custom', message: 'El operador in necesita una lista', path: ['documents', i, 'checks', j, 'value'] });
        }
      });
    });
  });
export type CaseDefinition = z.infer<typeof caseDefinitionSchema>;

/** Un tipo de documento del catálogo del agente. */
export const documentTypeSchema = z.object({
  key: keySchema,
  label: z.string().min(1),
  description: z.string().min(1),
  fields: z
    .array(z.object({ key: keySchema, label: z.string().min(1), type: fieldTypeSchema.default('string') }))
    .default([]),
});
export type DocumentType = z.infer<typeof documentTypeSchema>;

/**
 * Lo que se guarda en `chat_cases.requirements` al abrir un caso: la definición del tipo más
 * las entradas del catálogo que usa. Es una copia: si después cambia la configuración, el caso
 * abierto termina con las reglas con las que empezó.
 */
export const caseRequirementsSchema = z.object({
  case_type: keySchema,
  label: z.string(),
  definition: caseDefinitionSchema,
  catalog: z.record(documentTypeSchema),
});
export type CaseRequirements = z.infer<typeof caseRequirementsSchema>;
