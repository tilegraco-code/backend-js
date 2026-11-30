import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { signState, verifyStateData } from '../lib/oauth-state';
import { zernioApiService } from '../services/zernio-api.service';
import { ZernioConnectError, zernioService } from '../services/zernio.service';
import { TemplateError, zernioTemplatesService } from '../services/zernio-templates.service';
import { TEMPLATE_CATEGORIES, TEMPLATE_LANGUAGES } from '../services/zernio-templates.shape';

// El alta pasa por el Embedded Signup de Meta y en coexistencia el cliente tiene que
// escanear un QR desde la app: lleva más que los 10 min por defecto del state.
const STATE_MAX_AGE_MS = 60 * 60_000;

// Alta de canales vía Zernio ("WhatsApp Oficial"). PÚBLICAS: las pega el navegador.
// La seguridad la da el `state` firmado (igual que MercadoLibre) más la verificación
// de que la cuenta conectada pertenezca a un profile del cliente.
export async function zernioOauthRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  function dashboardUrl(status: string): string {
    const base = (process.env.DASHBOARD_URL ?? '').replace(/\/$/, '');
    return `${base}/dashboard/connect?zernio=${encodeURIComponent(status)}`;
  }

  // GET /api/zernio/connect?state=… → redirige al alta en la plataforma.
  //
  // La plataforma (y el inbox a reconectar, si aplica) viajan FIRMADOS en el state:
  // el dashboard valida rol y cupo antes de firmar, así que no pueden venir sueltos
  // en la query.
  r.get(
    '/connect',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Inicia el alta (o la reconexión) de un canal vía Zernio',
        querystring: z.object({ state: z.string().min(1) }),
      },
    },
    async (request, reply) => {
      const data = verifyStateData(request.query.state);
      const clientId = data?.client_id;
      if (!clientId) return reply.redirect(dashboardUrl('error'));
      const platform = (data.platform ?? 'whatsapp') as string;
      if (!['whatsapp', 'instagram', 'facebook'].includes(platform)) {
        return reply.redirect(dashboardUrl('error'));
      }
      const reconnectInboxId = data.reconnect_inbox_id ? Number(data.reconnect_inbox_id) : null;

      const publicUrl = (process.env.PUBLIC_URL ?? '').replace(/\/$/, '');
      if (!publicUrl) {
        request.log.error('PUBLIC_URL no configurada (la necesita el redirect de Zernio)');
        return reply.redirect(dashboardUrl('error'));
      }

      try {
        let profileId: string;
        let reconnectAccountId: string | undefined;
        if (reconnectInboxId) {
          const target = await zernioService.reconnectTarget(clientId, reconnectInboxId);
          if (!target || target.platform !== platform) return reply.redirect(dashboardUrl('error'));
          profileId = target.profileId;
          reconnectAccountId = target.accountId;
        } else {
          profileId = await zernioService.profileForNewAccount(
            clientId,
            platform as 'whatsapp' | 'instagram' | 'facebook',
          );
        }
        // Re-firmado: el ts arranca ahora y no cuando el dashboard armó el link.
        const state = signState(clientId);
        const redirectUrl = `${publicUrl}/api/zernio/callback?state=${encodeURIComponent(state)}`;
        const authUrl = await zernioApiService.getConnectUrl({
          platform: platform as 'whatsapp' | 'instagram' | 'facebook',
          profileId,
          redirectUrl,
          reconnectAccountId,
        });
        return reply.redirect(authUrl);
      } catch (err) {
        request.log.error({ err, clientId, platform }, 'zernio: no se pudo iniciar el alta');
        return reply.redirect(dashboardUrl('error'));
      }
    },
  );

  // GET /api/zernio/callback?state=&connected=&profileId=&accountId=&error=
  r.get(
    '/callback',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Vuelta del alta de Zernio',
        querystring: z
          .object({
            state: z.string().optional(),
            accountId: z.string().optional(),
            profileId: z.string().optional(),
            error: z.string().optional(),
          })
          .passthrough(),
      },
    },
    async (request, reply) => {
      const { state, accountId, profileId, error } = request.query;

      if (error) {
        // Errores de Zernio con sentido para el usuario (connection_cancelled,
        // whatsapp_number_already_connected, …): el dashboard los traduce.
        request.log.warn({ error }, 'zernio: alta con error');
        return reply.redirect(dashboardUrl(error));
      }

      const clientId = state ? verifyStateData(state, STATE_MAX_AGE_MS)?.client_id : null;
      if (!clientId || !accountId || !profileId) {
        return reply.redirect(dashboardUrl('error'));
      }

      try {
        await zernioService.finalizeConnection({ clientId, accountId, profileId }, request.log);
        return reply.redirect(dashboardUrl('connected'));
      } catch (err) {
        const code = err instanceof ZernioConnectError ? err.code : 'error';
        request.log.error({ err, clientId, accountId }, 'zernio: falló el cierre del alta');
        return reply.redirect(dashboardUrl(code === 'error' ? 'error' : 'forbidden'));
      }
    },
  );
}

// Rutas internas (x-internal-token / Bearer INTERNAL_API_KEY), para el dashboard.
export async function zernioRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // TemplateError → su status y mensaje (ya en castellano). El resto sigue al handler global.
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof TemplateError) return reply.status(err.status).send({ error: err.message });
    request.log.error({ err }, 'zernio: error no manejado');
    return reply.status(err.statusCode ?? 500).send({ error: err.statusCode ? err.message : 'Error interno' });
  });

  const clientQuery = z.object({ client_id: z.coerce.number().int().positive() });
  const inboxParams = z.object({ id: z.coerce.number().int().positive() });
  const templateRef = z.object({ name: z.string().min(1), language: z.string().min(1) });

  // ---------- Templates por canal ----------

  r.get(
    '/inboxes/:id/templates',
    { schema: { tags: ['zernio'], summary: 'Templates de WhatsApp del canal', params: inboxParams, querystring: clientQuery } },
    async (request) => zernioTemplatesService.list(request.query.client_id, request.params.id, request.log),
  );

  r.post(
    '/inboxes/:id/templates',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Crea un template (queda PENDING hasta que Meta lo revise)',
        params: inboxParams,
        querystring: clientQuery,
        body: z.object({
          name: z.string().min(1).max(512),
          category: z.enum(TEMPLATE_CATEGORIES),
          language: z.enum(TEMPLATE_LANGUAGES),
          header: z.string().max(60).nullish(),
          body: z.string().min(1).max(1024),
          footer: z.string().max(60).nullish(),
          examples: z.array(z.string().max(200)).max(20).optional(),
        }),
      },
    },
    async (request) => {
      const template = await zernioTemplatesService.create(
        request.query.client_id,
        request.params.id,
        request.body,
        request.log,
      );
      return { template };
    },
  );

  r.delete(
    '/inboxes/:id/templates/:name',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Borra una variante (nombre + idioma) de un template',
        params: inboxParams.extend({ name: z.string().min(1) }),
        querystring: clientQuery.extend({ language: z.string().min(1) }),
      },
    },
    async (request) => {
      await zernioTemplatesService.remove(
        request.query.client_id,
        request.params.id,
        request.params.name,
        request.query.language,
        request.log,
      );
      return { ok: true };
    },
  );

  // ---------- Template de seguimiento del Buddy ----------

  const workflowParams = z.object({ id: z.coerce.number().int().positive() });

  r.get(
    '/workflows/:id/followup-template',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Template de seguimiento del Buddy y opciones (aprobados en todos sus WhatsApp Oficial)',
        params: workflowParams,
        querystring: clientQuery,
      },
    },
    async (request) => zernioTemplatesService.followupOptions(request.query.client_id, request.params.id, request.log),
  );

  r.put(
    '/workflows/:id/followup-template',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Elige (o quita) el template de seguimiento del Buddy',
        params: workflowParams,
        querystring: clientQuery,
        body: z.object({ template: templateRef.nullable() }),
      },
    },
    async (request) => {
      await zernioTemplatesService.setFollowup(
        request.query.client_id,
        request.params.id,
        request.body.template,
        request.log,
      );
      return { ok: true };
    },
  );

  // ---------- Templates desde la bandeja ----------

  r.get(
    '/chats/templates',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Templates aprobados que se pueden mandar en un chat',
        querystring: clientQuery.extend({ chat_id: z.string().min(1) }),
      },
    },
    async (request) => ({
      templates: await zernioTemplatesService.approvedForChat(
        request.query.client_id,
        request.query.chat_id,
        request.log,
      ),
    }),
  );

  r.post(
    '/chats/send-template',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Envía un template en un chat (fuera de la ventana de 24 h)',
        querystring: clientQuery,
        body: templateRef.extend({
          chat_id: z.string().min(1),
          params: z.array(z.string().max(1000)).max(20).default([]),
        }),
      },
    },
    async (request) =>
      zernioTemplatesService.sendToChat(
        request.query.client_id,
        {
          chatId: request.body.chat_id,
          name: request.body.name,
          language: request.body.language,
          params: request.body.params,
        },
        request.log,
      ),
  );

  // GET /api/zernio/inboxes/health?client_id= → estado según Meta de cada WhatsApp Oficial.
  r.get(
    '/inboxes/health',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Estado de los canales de Zernio según Meta (bloqueo de envío, calidad, límite)',
        querystring: z.object({ client_id: z.coerce.number().int().positive() }),
      },
    },
    async (request, reply) => {
      const health = await zernioService.inboxHealth(request.query.client_id, request.log);
      return reply.send({ health });
    },
  );

  // DELETE /api/zernio/inboxes/:id?client_id= → borra la cuenta en Zernio y la fila.
  r.delete(
    '/inboxes/:id',
    {
      schema: {
        tags: ['zernio'],
        summary: 'Elimina un canal de Zernio',
        params: z.object({ id: z.coerce.number().int().positive() }),
        querystring: z.object({ client_id: z.coerce.number().int().positive() }),
      },
    },
    async (request, reply) => {
      const deleted = await zernioService.deleteInbox(
        request.query.client_id,
        request.params.id,
        request.log,
      );
      if (!deleted) return reply.status(404).send({ error: 'Not found' });
      return reply.send({ ok: true });
    },
  );
}
