import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import type { ForwardAttachment } from './attachment-ingest.service';

/**
 * Formato ÚNICO que recibe n8n, sin importar el provider (Unipile / Evolution).
 * Cada servicio normaliza su payload a esto antes de forwardear, así los flows
 * de n8n parsean siempre los mismos campos y no se rompen entre providers.
 */
export type N8nForwardPayload = {
  chat_id: string;
  nombre: string;
  question: string;
  /**
   * Contexto por turno que el runtime antepone al mensaje (`context.instructions`).
   * Lo usa Zernio para que el Buddy sepa que un DM empezó por un comentario. n8n lo ignora.
   */
  instructions?: string;
  /**
   * Adjuntos del mensaje, ya en Storage y con URL firmada (ver
   * attachment-ingest.service). Opcional: los mensajes de solo texto no lo mandan.
   *
   * Solo lo consume el runtime LangGraph. n8n lo ignora — el JSON extra no le
   * molesta y así el envelope sigue siendo uno solo para los dos caminos.
   */
  attachments?: ForwardAttachment[];
  /**
   * Segundos que espera la IA antes de responder, del canal por el que entró el
   * mensaje (`unipile_inboxes.response_delay_seconds`). Ausente o null = default
   * global del runtime. Como `attachments`, n8n lo ignora.
   */
  response_delay_seconds?: number | null;
  /**
   * Conversación de Zernio donde mostrar "escribiendo…" mientras corre el turno. Solo viene
   * si el canal lo tiene prendido (ver typingEnabled en zernio-webhook.service). n8n lo ignora.
   */
  typing?: { conversationId: string; accountId: string };
};

/**
 * Forwarder hacia el workflow n8n vinculado. POSTea el envelope normalizado.
 *
 * Solo resuelve `workflow.webhook_path` por id y hace el POST. La decisión
 * de SI forwardear (chat en estado `ia` + workflow asignado) la toma el servicio
 * que llama.
 *
 * Pensado para llamarse via setImmediate post-reply, así no bloquea el ACK.
 */
export async function forwardToN8n(
  payload: N8nForwardPayload,
  workflowId: number,
  log: FastifyBaseLogger,
): Promise<void> {
  const n8nHost = process.env.N8N_DEFAULT_HOST;
  if (!n8nHost) {
    log.warn('N8N_DEFAULT_HOST no configurado — saltando forward');
    return;
  }

  const { data: workflow, error } = await supabase
    .from('workflow')
    .select('webhook_path')
    .eq('id', workflowId)
    .single();

  if (error || !workflow?.webhook_path) {
    log.warn({ workflowId, error }, 'workflow sin webhook_path');
    return;
  }

  const webhookUrl = `${n8nHost.replace(/\/$/, '')}/webhook/${workflow.webhook_path}`;

  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    log.error({ err: e, webhookUrl }, 'n8n forward error');
  }
}
