// Rutina en curso de cada chat: qué rutina, en qué paso y qué datos juntó. Ver docs/rutinas-plan.md.
//
// backend-js es el dueño de estos datos, como con los casos: la rutina activa viaja en el
// contexto de cada turno (runViaAgent) y el runtime guarda el avance al final del turno con
// commit(). Un solo viaje por turno, con los pasos ejecutados incluidos.
import { z } from 'zod';
import { supabase } from '../lib/supabase';
import { routineDefinitionSchema } from '../schemas/routine';

export const ACTIVE_RUN_STATUSES = ['running', 'waiting_user', 'paused'] as const;
const TERMINAL_STATUSES = ['done', 'cancelled', 'handed_off', 'expired'] as const;
export const RUN_STATUSES = [...ACTIVE_RUN_STATUSES, ...TERMINAL_STATUSES] as const;

/**
 * Una rutina sin mensajes por más de esto vence: el cliente se fue y el próximo mensaje, días
 * después, no tiene por qué caer en un "¿me pasás el número de pedido?" de la semana pasada.
 * Se vence al leerla (no hace falta un job).
 */
export const RUN_TTL_HOURS = 24;

/** Lo que el runtime necesita para seguir la rutina. Va en `context.routine` del turno. */
export type ActiveRun = {
  id: number;
  agent_id: number;
  routine_id: number | null;
  routine_name: string;
  definition: unknown;
  current_key: string;
  vars: Record<string, unknown>;
  status: (typeof ACTIVE_RUN_STATUSES)[number];
  started_at: string;
  updated_at: string;
};

export const commitSchema = z.object({
  client_id: z.number().int().positive(),
  /** null = la rutina arrancó en este turno. */
  run_id: z.number().int().positive().nullable(),
  agent_id: z.number().int().positive(),
  routine_id: z.number().int().positive().nullable(),
  routine_name: z.string().min(1).max(80),
  definition: routineDefinitionSchema,
  current_key: z.string().min(1).max(64),
  vars: z.record(z.string(), z.unknown()),
  status: z.enum(RUN_STATUSES),
  steps: z
    .array(
      z.object({
        node_key: z.string().min(1).max(64),
        kind: z.string().min(1).max(20),
        input: z.unknown().optional(),
        output: z.unknown().optional(),
        decision: z.string().max(500).nullable().optional(),
      }),
    )
    .max(100),
});
export type CommitInput = z.infer<typeof commitSchema>;

export class RunConflictError extends Error {}

const COLUMNS = 'id, agent_id, routine_id, routine_name, definition, current_key, vars, status, started_at, updated_at';

export const routineRunsService = {
  /** Rutina activa del chat, o null. Si venció, la marca `expired` y devuelve null. */
  async getActive(clientId: number, chatId: string, now = new Date()): Promise<ActiveRun | null> {
    const { data, error } = await supabase
      .from('chat_routine_runs')
      .select(COLUMNS)
      .eq('client_id', clientId)
      .eq('chat_id', chatId)
      .in('status', ACTIVE_RUN_STATUSES as unknown as string[])
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const run = data as ActiveRun;

    if (now.getTime() - new Date(run.updated_at).getTime() > RUN_TTL_HOURS * 3_600_000) {
      const { error: expErr } = await supabase
        .from('chat_routine_runs')
        .update({ status: 'expired', ended_at: now.toISOString(), updated_at: now.toISOString() })
        .eq('id', run.id)
        .in('status', ACTIVE_RUN_STATUSES as unknown as string[]);
      if (expErr) throw expErr;
      return null;
    }
    return run;
  },

  /**
   * Para el panel de la bandeja: la última rutina del chat (en curso o terminada hace menos de
   * RUN_TTL_HOURS) con sus pasos, más viejos primero. null si no hay. Una en curso vencida se
   * marca `expired` antes (vía getActive).
   */
  async getLatestWithSteps(
    clientId: number,
    chatId: string,
  ): Promise<{ run: ActiveRun & { status: string; ended_at: string | null }; steps: unknown[] } | null> {
    await this.getActive(clientId, chatId);
    const since = new Date(Date.now() - RUN_TTL_HOURS * 3_600_000).toISOString();
    const { data, error } = await supabase
      .from('chat_routine_runs')
      .select(`${COLUMNS}, ended_at`)
      .eq('client_id', clientId)
      .eq('chat_id', chatId)
      .gte('updated_at', since)
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const run = data as ActiveRun & { status: string; ended_at: string | null };
    const { data: steps, error: sErr } = await supabase
      .from('chat_routine_steps')
      .select('node_key, kind, decision, output, created_at')
      .eq('run_id', run.id)
      .order('id', { ascending: true })
      .limit(200);
    if (sErr) throw sErr;
    return { run, steps: steps ?? [] };
  },

  /**
   * Guarda el avance del turno: crea el run (si arrancó ahora) o lo actualiza, y registra los
   * pasos. Devuelve el id del run. RunConflictError si ya hay otra rutina activa en el chat
   * (dos turnos pisándose) o si el run no es de este chat.
   */
  async commit(chatId: string, input: CommitInput): Promise<number> {
    const now = new Date().toISOString();
    const ended = (TERMINAL_STATUSES as readonly string[]).includes(input.status) ? now : null;
    const fields = {
      current_key: input.current_key,
      vars: input.vars,
      status: input.status,
      updated_at: now,
      ended_at: ended,
    };

    let runId: number;
    if (input.run_id == null) {
      const { data, error } = await supabase
        .from('chat_routine_runs')
        .insert({
          client_id: input.client_id,
          agent_id: input.agent_id,
          chat_id: chatId,
          routine_id: input.routine_id,
          routine_name: input.routine_name,
          definition: input.definition,
          ...fields,
        })
        .select('id')
        .single();
      if (error?.code === '23505') throw new RunConflictError('El chat ya tiene otra rutina en curso');
      if (error) throw error;
      runId = (data as { id: number }).id;
    } else {
      const { data, error } = await supabase
        .from('chat_routine_runs')
        .update(fields)
        .eq('id', input.run_id)
        .eq('chat_id', chatId)
        .eq('client_id', input.client_id)
        .select('id');
      if (error) throw error;
      if (!data?.length) throw new RunConflictError('La rutina no es de este chat');
      runId = input.run_id;
    }

    if (input.steps.length) {
      const { error } = await supabase.from('chat_routine_steps').insert(
        input.steps.map((s) => ({
          run_id: runId,
          client_id: input.client_id,
          node_key: s.node_key,
          kind: s.kind,
          input: s.input ?? null,
          output: s.output ?? null,
          decision: s.decision ?? null,
        })),
      );
      if (error) throw error;
    }
    return runId;
  },
};
