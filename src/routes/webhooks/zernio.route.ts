import { createHmac, timingSafeEqual } from 'node:crypto';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { zernioWebhookService } from '../../services/zernio-webhook.service';
import { dispatchToRuntime } from '../../services/agent-runtime.service';
import { zernioCommentsService } from '../../services/zernio-comments.service';
import type { ZernioWebhookPayload } from '../../types/zernio';

type RawRequest = FastifyRequest & { rawBody?: Buffer };

/**
 * X-Zernio-Signature = HMAC-SHA256 hex (minúsculas) del body CRUDO con el secret que
 * registramos en POST /v1/webhooks/settings. Re-serializar el JSON parseado no sirve:
 * cualquier diferencia de espacios u orden rompe la firma.
 */
function validSignature(raw: Buffer | undefined, header: unknown, secret: string): boolean {
  if (!raw || typeof header !== 'string' || !header) return false;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(header.trim().toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MESSAGE_EVENTS = new Set(['message.received', 'message.sent']);
const ACCOUNT_EVENTS = new Set([
  'account.connected',
  'account.disconnected',
  'account.restricted',
  'account.recovered',
]);

export async function zernioWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Parser propio SOLO en este plugin (encapsulado): guarda el body crudo para la
  // firma. El resto de las rutas sigue con el parser JSON por defecto.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    (req as RawRequest).rawBody = body as Buffer;
    try {
      done(null, (body as Buffer).length ? JSON.parse((body as Buffer).toString('utf8')) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // POST /api/webhooks/zernio — un solo webhook para todos los clientes; el
  // cliente se resuelve por account.accountId.
  app.post('/zernio', async (request, reply) => {
    const secret = process.env.ZERNIO_WEBHOOK_SECRET;
    if (!secret) {
      request.log.error('ZERNIO_WEBHOOK_SECRET no está configurado');
      return reply.status(500).send({ error: 'Webhook secret not configured' });
    }
    if (!validSignature((request as RawRequest).rawBody, request.headers['x-zernio-signature'], secret)) {
      return reply.status(401).send({ error: 'Invalid signature' });
    }

    const payload = (request.body ?? {}) as ZernioWebhookPayload;
    const event = payload.event ?? String(request.headers['x-zernio-event'] ?? '');
    payload.event = event;

    // Fase 0: las docs no traen ejemplos completos. Con el flag prendido se loguea el
    // payload entero para armar fixtures con datos reales.
    if (process.env.ZERNIO_WEBHOOK_LOG_PAYLOADS === '1') {
      request.log.info({ zernio_payload: payload }, `zernio webhook raw: ${event}`);
    }

    if (payload.test === true || event === 'webhook.test') {
      return reply.send({ ok: true, skipped: 'test' });
    }

    if (MESSAGE_EVENTS.has(event)) {
      const result = await zernioWebhookService.processMessage(payload, request.log);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });

      // Eco de algo que mandamos por la API: si es la respuesta privada a un comentario,
      // trae el conversationId del DM y hay que crear el chat en la bandeja.
      if (result.skipped === 'own_api_echo') {
        const log = request.log;
        setImmediate(() => {
          zernioCommentsService.linkPrivateReply(payload, log).catch((err) => {
            log.error({ err }, 'zernio: vincular respuesta privada falló');
          });
        });
      }

      // ACK inmediato (Zernio corta a los 5 s y reintenta); adjuntos y agente en background.
      if (result.forward || result.ingest) {
        const log = request.log;
        setImmediate(() => {
          zernioWebhookService.runBackground(result, log, dispatchToRuntime).catch((err) => {
            log.error({ err }, 'zernio: background falló');
          });
        });
      }
      return reply.send({ ok: true, ...(result.skipped ? { skipped: result.skipped } : {}) });
    }

    if (event === 'comment.received') {
      // El agente puede tardar más que los 5 s que espera Zernio: ACK y en background.
      const log = request.log;
      setImmediate(() => {
        zernioCommentsService.process(payload, log).catch((err) => {
          log.error({ err }, 'zernio: procesar comentario falló');
        });
      });
      return reply.send({ ok: true });
    }

    if (ACCOUNT_EVENTS.has(event)) {
      const result = await zernioWebhookService.processAccountEvent(payload, request.log);
      if (!result.ok) return reply.status(result.status).send({ error: result.error });
      return reply.send({ ok: true, ...(result.skipped ? { skipped: result.skipped } : {}) });
    }

    // delivered/read/failed y el resto: por ahora solo se registran.
    if (event === 'message.failed') {
      request.log.warn({ error: payload.error, message_id: payload.message?.id }, 'zernio: mensaje fallido');
    }
    return reply.send({ ok: true, skipped: event || 'unknown' });
  });
}
