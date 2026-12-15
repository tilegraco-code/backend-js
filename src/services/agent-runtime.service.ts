// Ruteo de ejecución del agente: n8n (flujo actual) vs agente-tilegra (LangGraph).
// El backend recibe el mensaje, decide el runtime por `agent.runtime`, y en el caso
// LangGraph orquesta él mismo TODO lo que antes hacía n8n al final: enviar la respuesta
// al canal, escribir agentuse (con los tokens que ya vienen inline) y escalar si hace falta.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { outgoingMessageService } from './outgoing-message.service';
import { forwardToN8n, N8nForwardPayload } from './n8n-forward';
import { casesService } from './cases.service';
import { routineRunsService } from './routine-runs.service';
import { zernioApiService } from './zernio-api.service';

// Messenger lo muestra 20 s y WhatsApp 25 s: se renueva antes de que se apague.
const TYPING_REFRESH_MS = 15_000;
// Tope por si el turno se cuelga: no dejar a nadie "escribiendo" para siempre.
const TYPING_MAX_MS = 3 * 60_000;

/**
 * Muestra "escribiendo…" y lo renueva hasta que se llame a la función devuelta. Best-effort:
 * un fallo se loguea y el turno sigue igual. Arranca con el turno, así que durante la espera
 * del canal (debounce) también se ve: para el contacto el Buddy ya está atendiendo.
 */
function startTyping(
  target: NonNullable<N8nForwardPayload['typing']>,
  log: FastifyBaseLogger,
): () => void {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    zernioApiService.sendTyping(target).catch((err) => {
      log.warn({ err, conversationId: target.conversationId }, 'zernio: "escribiendo…" falló');
    });
    if (Date.now() - startedAt + TYPING_REFRESH_MS < TYPING_MAX_MS) {
      timer = setTimeout(tick, TYPING_REFRESH_MS);
    }
  };
  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export type InvokeResponse = {
  response?: string | null;
  escalated?: boolean;
  escalation_reason?: string | null;
  /** Quién delegó: hoy solo 'routine' (paso "Delegar a un humano" de una Rutina); el Buddy solo no delega. */
  escalation_source?: 'buddy' | 'routine' | null;
  /** Solo si delegó una Rutina: el run y el paso. Ver docs/rutinas-plan.md. */
  routine_run_id?: number | null;
  routine_node_key?: string | null;
  usage?: { input_tokens?: number; input_cached_tokens?: number; output_tokens?: number };
  skipped?: boolean;
};

// Fecha de hoy (YYYY-MM-DD) en horario de Argentina — lo que hacía el nodo Date&Time de n8n.
function currentDateAr(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
  }).format(new Date());
}

/**
 * Solo la llamada a agente-tilegra, sin side-effects. Devuelve null si el runtime no
 * está configurado o falló (ya logueado).
 *
 * `extraContext` se mezcla con el contexto base (fecha, contacto, canal). Lo usan los
 * canales que no son un chat, como las preguntas de ML, para pasar `instructions`.
 */
export async function invokeAgent(
  input: {
    agentId: number;
    chatId: string;
    message: string;
    senderName: string;
    channel: string;
    attachments?: N8nForwardPayload['attachments'];
    extraContext?: Record<string, unknown>;
    /** Espera del canal antes de responder. Ausente/null = default global del runtime. */
    responseDelaySeconds?: number | null;
  },
  log: FastifyBaseLogger,
): Promise<InvokeResponse | null> {
  const url = process.env.AGENT_RUNTIME_URL;
  const internalKey = process.env.INTERNAL_API_KEY ?? '';
  if (!url) {
    log.warn('AGENT_RUNTIME_URL no configurado — no puedo ejecutar el flujo LangGraph');
    return null;
  }

  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${internalKey}` },
      body: JSON.stringify({
        agent_id: input.agentId,
        chat_id: input.chatId,
        message: input.message,
        context: {
          sender_name: input.senderName,
          current_date: currentDateAr(),
          channel: input.channel,
          ...input.extraContext,
        },
        // Adjuntos ya en Storage, con URL firmada de vida corta. El runtime decide
        // qué hacer con cada uno (ver docs/imagenes-y-documentos-plan.md); acá solo
        // se pasan. Ausente en los mensajes de solo texto.
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.responseDelaySeconds != null
          ? { debounce_seconds: input.responseDelaySeconds }
          : {}),
      }),
    });
    if (!res.ok) {
      log.error({ status: res.status, agentId: input.agentId }, 'agente-tilegra /invoke no-2xx');
      return null;
    }
    return (await res.json()) as InvokeResponse;
  } catch (e) {
    log.error({ err: e, agentId: input.agentId }, 'agente-tilegra /invoke error');
    return null;
  }
}

/**
 * agentuse — con los tokens INLINE (no necesita el backfill). Separamos el input
 * cacheado del no cacheado para que el costo real sea calculable
 * (precios por modelo y fecha en dashboard-tilegra/lib/llmPricing.ts). Cada fila cuenta como un uso.
 */
export async function recordAgentUse(
  input: {
    agentId: number;
    clientId: number;
    channel: string;
    question: string;
    response: string;
    usage?: InvokeResponse['usage'];
  },
  log: FastifyBaseLogger,
): Promise<void> {
  const usage = input.usage ?? {};
  const { error } = await supabase.from('agentuse').insert({
    agent_id: input.agentId,
    client_id: input.clientId,
    channel: input.channel,
    question: input.question,
    response: input.response,
    input_tokens: usage.input_tokens ?? 0,
    input_cached_tokens: usage.input_cached_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    tokens_synced: true,
  });
  if (error) log.error({ useErr: error, agentId: input.agentId }, 'agentuse insert falló');
}

/**
 * Ejecuta el turno vía agente-tilegra y se hace cargo de los side-effects.
 */
export async function runViaAgent(
  payload: N8nForwardPayload,
  agentId: number,
  clientId: number,
  channel: string,
  log: FastifyBaseLogger,
): Promise<void> {
  // 1. Invocar al agente (caja negra).
  //
  // Si el chat tiene un caso activo, su estado viaja en el contexto de CADA turno: el agente
  // siempre ve qué falta sin depender de acordarse de consultar. Si la consulta falla, el turno
  // sale igual sin el caso.
  //
  // Lo mismo con la rutina en curso (docs/rutinas-plan.md): el runtime la sigue desde el paso en
  // que quedó. Si la consulta falla, el turno sale sin rutina (se atiende normal).
  const [activeCase, activeRoutine] = await Promise.all([
    casesService.getActive(clientId, payload.chat_id).catch((err) => {
      log.error({ err, chatId: payload.chat_id }, 'no se pudo leer el caso activo del chat');
      return null;
    }),
    routineRunsService.getActive(clientId, payload.chat_id).catch((err) => {
      log.error({ err, chatId: payload.chat_id }, 'no se pudo leer la rutina activa del chat');
      return null;
    }),
  ]);
  const stopTyping = payload.typing ? startTyping(payload.typing, log) : null;
  const result = await invokeAgent(
    {
      agentId,
      chatId: payload.chat_id,
      message: payload.question,
      senderName: payload.nombre,
      channel,
      attachments: payload.attachments,
      responseDelaySeconds: payload.response_delay_seconds,
      ...(activeCase || activeRoutine || payload.instructions
        ? {
            extraContext: {
              ...(activeCase ? { case: activeCase } : {}),
              ...(activeRoutine ? { routine: activeRoutine } : {}),
              ...(payload.instructions ? { instructions: payload.instructions } : {}),
            },
          }
        : {}),
    },
    log,
  ).finally(() => stopTyping?.());
  if (!result) return;

  // Debounce descartó este turno (llegó un mensaje más nuevo).
  if (result.skipped) return;

  const response = (result.response ?? '').trim();

  // 2. Enviar la respuesta al canal (reusa el envío saliente del backend).
  if (response) {
    const sent = await outgoingMessageService.sendOutgoing(
      { clientId, chatId: payload.chat_id, text: response },
      log,
    );
    if (!sent.ok) log.error({ agentId, chatId: payload.chat_id, err: sent.error }, 'envío falló');
  }

  // 3. agentuse.
  await recordAgentUse(
    { agentId, clientId, channel, question: payload.question, response, usage: result.usage },
    log,
  );

  // 4. Delegar a un humano (lo decidió el Buddy o un paso de una Rutina) — reusa el
  //    /api/escalate del dashboard, que apaga la IA en el chat, guarda el learning y avisa.
  if (result.escalated) {
    const dashboardUrl = process.env.DASHBOARD_URL;
    const internalKey = process.env.INTERNAL_API_KEY ?? '';
    if (dashboardUrl) {
      try {
        await fetch(`${dashboardUrl.replace(/\/$/, '')}/api/escalate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-key': internalKey },
          body: JSON.stringify({
            chat_id: payload.chat_id,
            reason: result.escalation_reason,
            source: result.escalation_source ?? 'buddy',
            routine_run_id: result.routine_run_id ?? null,
            routine_node_key: result.routine_node_key ?? null,
          }),
        });
      } catch (e) {
        log.error({ err: e, agentId }, 'escalación falló');
      }
    }
  }
}

/**
 * Invalida el cache de config/agente en agente-tilegra cuando cambia la config de un agente
 * LangGraph (system message, tareas, tools) → los cambios pegan al toque en vez de esperar el
 * TTL. No-op para agentes n8n (esos leen la config en vivo). Best-effort.
 * Lo llama el dashboard vía `POST /api/agents/:id/refresh-runtime` (el dashboard no conoce al
 * runtime; delega en el backend).
 *
 * EN CASCADA: si el agente que cambió es rama de uno o más routers, hay que invalidar también
 * a esos padres. El runtime compila el router con las ramas ADENTRO (un solo objeto cacheado
 * por agent_id), así que invalidar sólo al hijo lo dejaría sirviendo la versión vieja de la
 * rama hasta que venciera su TTL.
 *
 * NO se filtra por `agent.runtime`. Antes se hacía, para ahorrar la llamada en agentes de n8n,
 * pero eso rompía la cascada: un sub-agente con runtime 'n8n' quedaba afuera y su config seguía
 * cacheada en Redis, así que el padre se recompilaba leyendo la rama vieja. El /refresh del
 * runtime es idempotente y barato (borra una clave que puede no existir), así que sale más
 * barato llamarlo de más que razonar sobre a quién le corresponde.
 */
export async function refreshAgentRuntimeCache(
  agentId: number,
  log?: FastifyBaseLogger,
): Promise<void> {
  const url = process.env.AGENT_RUNTIME_URL;
  const internalKey = process.env.INTERNAL_API_KEY ?? '';
  if (!url) return;

  // El agente que cambió + los routers que lo tienen como rama.
  const { data: padres } = await supabase
    .from('agent_route')
    .select('parent_agent_id')
    .eq('child_agent_id', agentId);
  const aRefrescar = [
    ...new Set([agentId, ...(padres ?? []).map((p) => p.parent_agent_id as number)]),
  ];

  await Promise.all(
    aRefrescar.map(async (id) => {
      try {
        await fetch(`${url.replace(/\/$/, '')}/agents/${id}/refresh`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${internalKey}` },
        });
      } catch (e) {
        log?.error({ err: e, agentId: id, origen: agentId }, 'refresh del runtime falló');
      }
    }),
  );
}

/**
 * Decide el runtime del agente vinculado al workflow y ejecuta por el camino que corresponda.
 * Reemplaza la llamada directa a `forwardToN8n` en los webhooks.
 */
export async function dispatchToRuntime(
  payload: N8nForwardPayload,
  workflowId: number,
  channel: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const { data: wf } = await supabase
    .from('workflow')
    .select('agent_id, client_id')
    .eq('id', workflowId)
    .single();

  if (!wf?.agent_id) {
    // Sin agente resuelto → comportamiento actual (n8n).
    await forwardToN8n(payload, workflowId, log);
    return;
  }

  const { data: agent } = await supabase
    .from('agent')
    .select('runtime')
    .eq('agent_id', wf.agent_id)
    .maybeSingle();

  if ((agent?.runtime ?? 'n8n') === 'langgraph') {
    await runViaAgent(payload, wf.agent_id, wf.client_id ?? 0, channel, log);
  } else {
    await forwardToN8n(payload, workflowId, log);
  }
}
