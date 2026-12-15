// Forma de una rutina, tal como la editan el panel Rutinas y el copiloto.
// Ver docs/rutinas-plan.md.
//
// Acá se valida la FORMA de cada nodo y flecha. Las reglas del árbol (un inicio, sin ciclos,
// ramas completas, variables definidas antes de usarse) están en
// src/services/routine-validator.ts, que corre después de este esquema.
import { z } from 'zod';

/** Id de un nodo dentro de la rutina. El panel usa uuids; el copiloto, nombres cortos. */
const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Nombre de una variable de la rutina (lo que junta un "Pedir dato" o devuelve una tool). */
export const VAR_NAME = /^[a-z][a-z0-9_]{0,49}$/;
/** Variable con camino opcional dentro del resultado de una tool: `stock` o `stock.cantidad`. */
const VAR_PATH = /^[a-z][a-z0-9_]{0,49}(\.[A-Za-z0-9_]{1,50})*$/;

const nodeId = z.string().regex(NODE_ID, 'Id de paso inválido');
const varName = z
  .string()
  .regex(VAR_NAME, 'El nombre del dato va en minúsculas, sin espacios ni acentos (ej. numero_pedido)');
const position = z.object({ x: z.number(), y: z.number() }).optional();
const text = (max: number, empty: string) => z.string().trim().min(1, empty).max(max);

export const ROUTINE_NODE_KINDS = ['start', 'ask', 'coverage', 'tool', 'condition', 'reply', 'handoff'] as const;
export type RoutineNodeKind = (typeof ROUTINE_NODE_KINDS)[number];

const startNode = z.object({ id: nodeId, kind: z.literal('start'), position });

/** Un dato de un paso "Pedir dato". */
const askField = z.object({
  var: varName,
  label: text(100, 'El dato necesita un nombre'),
  type: z.enum(['text', 'number', 'date', 'email', 'phone', 'yes_no']).default('text'),
  hint: z.string().trim().max(300).optional(),
});
export type AskField = z.infer<typeof askField>;

/**
 * Pedir dato: la IA pide uno o varios datos juntos y los extrae de las respuestas; si el cliente
 * da algunos, después pide solo los que faltan.
 *
 * Forma vieja (un solo dato con var/label/type/hint en el nodo): se acepta y se pasa a `fields`.
 */
const askNode = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== 'object' || 'fields' in raw || !('var' in raw)) return raw;
    const { var: v, label, type, hint, ...rest } = raw as Record<string, unknown>;
    return { ...rest, fields: [{ var: v, label, type, hint }] };
  },
  z.object({
    id: nodeId,
    kind: z.literal('ask'),
    position,
    fields: z.array(askField).min(1, 'Elegí al menos un dato para pedir').max(10, 'Máximo 10 datos por paso'),
  }),
);

/**
 * Pedir cobertura (Buddies de Turnos): obra social o prepaga, plan y número de afiliado. No lleva
 * config: las coberturas que se aceptan salen de la Agenda, así se cargan en un solo lugar.
 */
const coverageNode = z.object({ id: nodeId, kind: z.literal('coverage'), position });
/** Los datos que junta. Mismas claves que pide la reserva (patientFields en appointment-config.ts). */
export const COVERAGE_VARS = ['cobertura', 'plan_cobertura', 'numero_afiliado'] as const;

/**
 * Herramientas de Turnos que puede usar un paso. Son las mismas que el Buddy usa en la charla
 * (agente-tilegra/app/tools/appointments.py), sobre el Google Calendar de cada profesional.
 */
export const NATIVE_TOOLS = {
  // Busca, ofrece opciones y espera a que el cliente elija: el resultado es el horario elegido.
  buscar_turnos: 'Ofrecer horarios libres',
  reservar_turno: 'Reservar turno',
  mis_turnos: 'Ver sus turnos',
  reprogramar_turno: 'Reprogramar turno',
  cancelar_turno: 'Cancelar turno',
  datos_guardados: 'Ver datos de la ficha',
} as const;
export type NativeTool = keyof typeof NATIVE_TOOLS;

/**
 * Usar tool: la corre el código. Los argumentos los detecta la IA con lo que ya se habló; lo que
 * falte se lo pide al cliente antes de correrla. El resultado queda en `save_as`.
 *
 * La herramienta es UNA de tres: una de Turnos (`native_tool`, ver NATIVE_TOOLS), una propia del Buddy (`tool_id`, fila de `agent_tools`: TiendaNube,
 * WooCommerce, API personalizada…) o una acción de Composio (`composio_slug`, de
 * `agentprops.mcp_toolkits`: Google Sheets, Gmail…), que no viven en `agent_tools`.
 */
const toolNode = z
  .object({
    id: nodeId,
    kind: z.literal('tool'),
    position,
    tool_id: z.number().int().positive().optional(),
    composio_slug: z.string().regex(/^[A-Z0-9_]{1,100}$/, 'Acción de Composio inválida').optional(),
    native_tool: z.enum(Object.keys(NATIVE_TOOLS) as [NativeTool, ...NativeTool[]]).optional(),
    /** Cómo usarla ("mandame un mail con {{nombre}} y {{email}}"). Los {{dato}} son datos juntados antes. */
    instruction: z.string().trim().max(1000).optional(),
    save_as: varName,
  })
  .refine((n) => [n.tool_id, n.composio_slug, n.native_tool].filter((x) => x != null).length === 1, {
    message: 'Elegí una herramienta',
    path: ['tool_id'],
  });

const RULE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'empty', 'not_empty'] as const;
export const OPS_WITHOUT_VALUE: readonly (typeof RULE_OPS)[number][] = ['empty', 'not_empty'];

/** Condición por regla: código puro contra un dato juntado. */
const ruleCondition = z.object({
  id: nodeId,
  kind: z.literal('condition'),
  position,
  mode: z.literal('rule'),
  var: z.string().regex(VAR_PATH, 'Dato inválido (ej. stock o stock.cantidad)'),
  op: z.enum(RULE_OPS),
  value: z.union([z.string().max(200), z.number(), z.boolean()]).optional(),
});

/** Condición por pregunta: la IA contesta sí o no, y queda registrado. */
const questionCondition = z.object({
  id: nodeId,
  kind: z.literal('condition'),
  position,
  mode: z.literal('question'),
  question: text(300, 'La condición necesita una pregunta'),
});

/** Responder: la IA redacta con la instrucción y los datos juntados. */
const replyNode = z.object({
  id: nodeId,
  kind: z.literal('reply'),
  position,
  instruction: text(1000, 'Decí qué tiene que responder'),
});

/** Delegar a un humano: apaga la IA en el chat y avisa. */
const handoffNode = z.object({
  id: nodeId,
  kind: z.literal('handoff'),
  position,
  message: z.string().trim().max(500).optional(),
  reason: z.string().trim().max(300).optional(),
});

/** `{{dato}}` o `{{dato.campo}}` dentro de un texto: lo reemplaza el runtime con lo juntado. */
export const TEMPLATE_REF = /\{\{\s*([a-z][a-z0-9_]{0,49})((?:\.[A-Za-z0-9_]{1,50})*)\s*\}\}/g;

export const routineNodeSchema = z.union([
  startNode,
  askNode,
  coverageNode,
  toolNode,
  ruleCondition,
  questionCondition,
  replyNode,
  handoffNode,
]);
export type RoutineNode = z.infer<typeof routineNodeSchema>;

export const routineEdgeSchema = z.object({
  from: nodeId,
  to: nodeId,
  // yes/no: salidas de una condición. error: qué hacer si la tool falla.
  branch: z.enum(['yes', 'no', 'error']).optional(),
});
export type RoutineEdge = z.infer<typeof routineEdgeSchema>;

export const routineDefinitionSchema = z.object({
  nodes: z.array(routineNodeSchema).min(2, 'La rutina necesita al menos un paso').max(60, 'Máximo 60 pasos por rutina'),
  edges: z.array(routineEdgeSchema).max(120),
});
export type RoutineDefinition = z.infer<typeof routineDefinitionSchema>;

export const routineInputSchema = z.object({
  name: text(80, 'La rutina necesita un nombre'),
  trigger: text(500, 'Decí cuándo arranca la rutina'),
  enabled: z.boolean().default(true),
  sort_order: z.number().int().min(0).max(1000).optional(),
  definition: routineDefinitionSchema,
});
export type RoutineInput = z.infer<typeof routineInputSchema>;

/** Para editar: cualquier subconjunto. Se mezcla con lo guardado y se valida entero. */
export const routinePatchSchema = routineInputSchema.partial();
