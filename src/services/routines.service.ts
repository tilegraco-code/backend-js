// Rutinas de un Buddy: alta, edición, baja y lo que se le pasa al runtime.
// Ver docs/rutinas-plan.md, src/schemas/routine.ts y src/services/routine-validator.ts.
//
// Lo usan el panel Rutinas del dashboard (que verifica la sesión y que el Buddy sea del cliente
// antes de llamar acá) y el copiloto. Los dos pasan por la misma validación: lo que se guarda
// siempre lo puede recorrer el ejecutor.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import {
  NATIVE_TOOLS,
  routineDefinitionSchema,
  routineInputSchema,
  routinePatchSchema,
  type RoutineDefinition,
} from '../schemas/routine';
import { validateRoutine, type RoutineIssue, type ValidateOptions } from './routine-validator';
import { openaiService } from './openai.service';
import { refreshAgentRuntimeCache } from './agent-runtime.service';
import { composioService } from './composio.service';
import { appointmentConfigService } from './appointment-config.service';
import { bookingTemplate, booksAppointments } from './booking-routine';
import { isOperational } from '../schemas/appointment-config';

export type Routine = {
  id: number;
  agent_id: number;
  name: string;
  trigger: string;
  definition: RoutineDefinition;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

export type RoutineForRuntime = Pick<Routine, 'id' | 'name' | 'trigger' | 'definition'>;

export type SaveResult =
  | { ok: true; routine: Routine; warnings: string[] }
  | { ok: false; status: 422; issues: RoutineIssue[] }
  | { ok: false; status: 404 | 409; error: string };

const COLUMNS = 'id, agent_id, name, trigger, definition, enabled, sort_order, created_at, updated_at';
const COORDINATOR_ERROR = 'Un Coordinador no tiene rutinas: armalas en los Buddies de su equipo.';

/** Cliente del Buddy y si es Coordinador. null si el Buddy no existe. */
async function agentInfo(agentId: number): Promise<{ clientId: number; isCoordinator: boolean } | null> {
  const { data: agent, error } = await supabase
    .from('agent')
    .select('project_id, agent_type, kind')
    .eq('agent_id', agentId)
    .maybeSingle();
  if (error) throw error;
  if (!agent) return null;
  const a = agent as { project_id: number | null; agent_type: string | null; kind: string | null };
  let clientId = 0;
  if (a.project_id != null) {
    const { data: project, error: pErr } = await supabase
      .from('project')
      .select('client_id')
      .eq('project_id', a.project_id)
      .maybeSingle();
    if (pErr) throw pErr;
    clientId = (project as { client_id: number } | null)?.client_id ?? 0;
  }
  return { clientId, isCoordinator: a.agent_type === 'router' || a.kind === 'coordinator' };
}

/** La agenda guardada de un Buddy de Turnos, o null. Un Buddy que cambió de tipo la conserva, pero no cuenta. */
async function agendaOf(agentId: number) {
  const { data, error } = await supabase.from('agent').select('kind').eq('agent_id', agentId).maybeSingle();
  if (error) throw error;
  return data?.kind === 'appointments' ? appointmentConfigService.get(agentId) : null;
}

/**
 * Herramientas del Buddy hoy: un paso "Usar herramienta" solo puede usar esas. Las propias
 * (agent_tools habilitadas), las acciones de Composio elegidas (agentprops.mcp_toolkits) y, en un
 * Buddy de Turnos con agenda, las de turnos.
 */
async function enabledTools(agentId: number, opts: { running?: boolean } = {}): Promise<Required<ValidateOptions>> {
  const [{ data, error }, mcp, turnos] = await Promise.all([
    supabase.from('agent_tools').select('id').eq('agent_id', agentId).eq('enabled', true),
    composioService.getAgentMcpTools(agentId),
    agendaOf(agentId),
  ]);
  if (error) throw error;
  // Al guardar alcanza con ser de Turnos (las prestaciones se cargan desde la misma rutina); para
  // correr, la agenda ya tiene que poder dar turnos.
  const agenda = turnos && (!opts.running || isOperational(turnos.config)) ? turnos : null;
  return {
    toolIds: new Set((data ?? []).map((t) => t.id as number)),
    composioSlugs: new Set(Object.values(mcp).flat()),
    nativeTools: new Set(
      agenda ? Object.keys(NATIVE_TOOLS).filter((t) => t !== 'datos_guardados' || agenda.config.modules.records) : [],
    ),
    hasCoverage: Boolean(agenda?.config.coverage.insurers.length),
  };
}

function zodIssues(error: { issues: { path: (string | number)[]; message: string }[] }): RoutineIssue[] {
  return error.issues.map((i) => ({ path: i.path, message: i.message }));
}

/**
 * Avisos de disparadores que se pisan con otras rutinas prendidas del Buddy. Best-effort: si el
 * modelo no contesta, se guarda igual sin aviso (es un aviso, no una validación).
 */
async function overlapWarnings(
  agentId: number,
  target: { id?: number; name: string; trigger: string },
  log: FastifyBaseLogger,
): Promise<string[]> {
  const { data, error } = await supabase
    .from('agent_routines')
    .select('id, name, trigger')
    .eq('agent_id', agentId)
    .eq('enabled', true);
  if (error) throw error;
  const others = (data ?? []).filter((r) => r.id !== target.id) as { name: string; trigger: string }[];
  if (!others.length) return [];
  try {
    const names = await openaiService.findOverlappingTriggers(target, others);
    return names.map(
      (n) =>
        `«${target.name}» y «${n}» se pisan: un mismo mensaje podría arrancar las dos. ` +
        'Ajustá los disparadores para que cada mensaje caiga en una sola.',
    );
  } catch (err) {
    log.warn({ err, agentId }, 'routines: no se pudo chequear si los disparadores se pisan');
    return [];
  }
}

export const routinesService = {
  async list(agentId: number): Promise<Routine[]> {
    const { data, error } = await supabase
      .from('agent_routines')
      .select(COLUMNS)
      .eq('agent_id', agentId)
      .order('sort_order')
      .order('id');
    if (error) throw error;
    return (data ?? []) as Routine[];
  },

  async create(agentId: number, input: unknown, log: FastifyBaseLogger): Promise<SaveResult> {
    const info = await agentInfo(agentId);
    if (!info) return { ok: false, status: 404, error: 'Buddy no encontrado' };
    if (info.isCoordinator) return { ok: false, status: 409, error: COORDINATOR_ERROR };

    const parsed = routineInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 422, issues: zodIssues(parsed.error) };
    const r = parsed.data;

    const issues = validateRoutine(r.definition, await enabledTools(agentId));
    if (issues.length) return { ok: false, status: 422, issues };

    // Por defecto, al final de la lista.
    let sortOrder = r.sort_order;
    if (sortOrder === undefined) {
      const { data: last } = await supabase
        .from('agent_routines')
        .select('sort_order')
        .eq('agent_id', agentId)
        .order('sort_order', { ascending: false })
        .limit(1)
        .maybeSingle();
      sortOrder = ((last as { sort_order: number } | null)?.sort_order ?? -1) + 1;
    }

    const { data, error } = await supabase
      .from('agent_routines')
      .insert({
        agent_id: agentId,
        client_id: info.clientId,
        name: r.name,
        trigger: r.trigger,
        definition: r.definition,
        enabled: r.enabled,
        sort_order: sortOrder,
      })
      .select(COLUMNS)
      .single();
    if (error?.code === '23505') {
      return { ok: false, status: 422, issues: [{ path: ['name'], message: 'Ya hay una rutina con ese nombre en este Buddy' }] };
    }
    if (error) throw error;
    const routine = data as Routine;

    const warnings = routine.enabled ? await overlapWarnings(agentId, routine, log) : [];
    log.info({ agentId, routineId: routine.id, steps: r.definition.nodes.length, warnings: warnings.length }, 'routines: creada');
    await refreshAgentRuntimeCache(agentId, log);
    return { ok: true, routine, warnings };
  },

  /**
   * Crea la rutina pre-armada para sacar turnos. `onlyIfNone`: al cargar la agenda por primera vez,
   * para un Buddy que todavía no tiene ninguna rutina.
   */
  async createBooking(agentId: number, log: FastifyBaseLogger, opts: { onlyIfNone?: boolean } = {}): Promise<SaveResult> {
    const agenda = await agendaOf(agentId);
    if (!agenda) return { ok: false, status: 409, error: 'Este Buddy no es de Turnos.' };
    const current = await this.list(agentId);
    if (current.some((r) => booksAppointments(r.definition)) || (opts.onlyIfNone && current.length)) {
      return { ok: false, status: 409, error: 'Este Buddy ya tiene una rutina para sacar turnos.' };
    }
    return this.create(agentId, bookingTemplate(agenda.config), log);
  },

  /** Edita cualquier subconjunto de campos. Se mezcla con lo guardado y se valida entero. */
  async update(agentId: number, routineId: number, patch: unknown, log: FastifyBaseLogger): Promise<SaveResult> {
    const parsedPatch = routinePatchSchema.safeParse(patch);
    if (!parsedPatch.success) return { ok: false, status: 422, issues: zodIssues(parsedPatch.error) };

    const { data: current, error: readErr } = await supabase
      .from('agent_routines')
      .select(COLUMNS)
      .eq('id', routineId)
      .eq('agent_id', agentId)
      .maybeSingle();
    if (readErr) throw readErr;
    if (!current) return { ok: false, status: 404, error: 'Rutina no encontrada' };

    const info = await agentInfo(agentId);
    if (!info) return { ok: false, status: 404, error: 'Buddy no encontrado' };
    // Un Buddy que pasó a Coordinador conserva sus rutinas (no corren), pero no se editan.
    if (info.isCoordinator) return { ok: false, status: 409, error: COORDINATOR_ERROR };

    const p = parsedPatch.data;
    const merged = routineInputSchema.safeParse({
      name: p.name ?? current.name,
      trigger: p.trigger ?? current.trigger,
      enabled: p.enabled ?? current.enabled,
      sort_order: p.sort_order ?? current.sort_order,
      definition: p.definition ?? current.definition,
    });
    if (!merged.success) return { ok: false, status: 422, issues: zodIssues(merged.error) };
    const r = merged.data;

    const issues = validateRoutine(r.definition, await enabledTools(agentId));
    if (issues.length) return { ok: false, status: 422, issues };

    const { data, error } = await supabase
      .from('agent_routines')
      .update({
        name: r.name,
        trigger: r.trigger,
        definition: r.definition,
        enabled: r.enabled,
        sort_order: r.sort_order,
        updated_at: new Date().toISOString(),
      })
      .eq('id', routineId)
      .eq('agent_id', agentId)
      .select(COLUMNS)
      .single();
    if (error?.code === '23505') {
      return { ok: false, status: 422, issues: [{ path: ['name'], message: 'Ya hay una rutina con ese nombre en este Buddy' }] };
    }
    if (error) throw error;
    const routine = data as Routine;

    // Solo vale la pena re-chequear si cambió algo que afecta a cuándo arranca.
    const triggerChanged = p.trigger !== undefined || p.name !== undefined || (p.enabled === true && !current.enabled);
    const warnings = routine.enabled && triggerChanged ? await overlapWarnings(agentId, routine, log) : [];
    log.info({ agentId, routineId, fields: Object.keys(p), warnings: warnings.length }, 'routines: editada');
    await refreshAgentRuntimeCache(agentId, log);
    return { ok: true, routine, warnings };
  },

  /**
   * Borra la rutina. Un chat que la tenía a medias sigue con su copia (`chat_routine_runs.definition`)
   * hasta terminar o vencer.
   */
  async remove(agentId: number, routineId: number, log: FastifyBaseLogger): Promise<boolean> {
    const { data, error } = await supabase
      .from('agent_routines')
      .delete()
      .eq('id', routineId)
      .eq('agent_id', agentId)
      .select('id');
    if (error) throw error;
    const deleted = (data ?? []).length > 0;
    if (deleted) {
      log.info({ agentId, routineId }, 'routines: borrada');
      await refreshAgentRuntimeCache(agentId, log);
    }
    return deleted;
  },

  /**
   * Rutinas prendidas, para runtime-config. Se revalidan contra las herramientas de HOY: si
   * después de guardar una rutina apagaron o borraron una tool que usa, esa rutina no se manda
   * (el ejecutor no la podría completar) y queda en el log. Un Coordinador no tiene rutinas.
   */
  async forRuntime(agentId: number, log?: FastifyBaseLogger): Promise<RoutineForRuntime[]> {
    const [{ data, error }, tools] = await Promise.all([
      supabase
        .from('agent_routines')
        .select('id, name, trigger, definition')
        .eq('agent_id', agentId)
        .eq('enabled', true)
        .order('sort_order')
        .order('id'),
      enabledTools(agentId, { running: true }),
    ]);
    if (error) throw error;

    const out: RoutineForRuntime[] = [];
    for (const row of data ?? []) {
      const def = routineDefinitionSchema.safeParse(row.definition);
      const issues = def.success ? validateRoutine(def.data, tools) : [{ message: 'definición con forma inválida' }];
      if (!def.success || issues.length) {
        log?.warn({ agentId, routineId: row.id, issues: issues.map((i) => i.message) }, 'routines: rutina inválida, no se manda al runtime');
        continue;
      }
      out.push({ id: row.id as number, name: row.name as string, trigger: row.trigger as string, definition: def.data });
    }
    return out;
  },
};
