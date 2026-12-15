import { FastifyInstance } from 'fastify';
import { healthRoute } from './health.route';
import { exampleRoute } from './example.route';
import { webhookRoutes } from './webhooks';
import { messagesRoute } from './messages.route';
import { adminFollowUpRoute } from './admin/follow-up.route';
import { adminAccountLifecycleRoute } from './admin/account-lifecycle.route';
import { adminUsageBillingRoute } from './admin/usage-billing.route';
import { adminWeeklyReportRoute } from './admin/weekly-report.route';
import { adminAppointmentsRetentionRoute } from './admin/appointments-retention.route';
import { weeklyReportUnsubscribeRoute } from './weekly-report-unsubscribe.route';
import { tiendanubeOauthRoutes } from './tiendanube-oauth.route';
import { tiendanubeRoutes } from './tiendanube.route';
import { toolsRoutes } from './tools.route';
import { shipnowRoutes } from './shipnow.route';
import { woocommerceRoutes } from './woocommerce.route';
import { woocommerceOauthRoutes } from './woocommerce-oauth.route';
import { mercadolibreOauthRoutes } from './mercadolibre-oauth.route';
import { mercadolibreRoutes } from './mercadolibre.route';
import { googleOauthRoutes } from './google-oauth.route';
import { googleRoutes } from './google.route';
import { composioRoutes } from './composio.route';
import { agentsRoute } from './agents.route';
import { chatDocumentsRoutes } from './chat-documents.route';
import { casesRoutes } from './cases.route';
import { caseConfigRoutes } from './case-config.route';
import { routinesRoutes } from './routines.route';
import { routineRunsRoutes } from './routine-runs.route';
import { appointmentsRoutes } from './appointments.route';
import { appointmentConfigRoutes } from './appointment-config.route';
import { metaCapiRoute } from './meta-capi.route';
import { zernioOauthRoutes, zernioRoutes } from './zernio-oauth.route';
import { internalTokenAuth } from '../middlewares/auth.middleware';

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoute);

  // Webhooks públicos (Unipile + Evolution), cada uno con su propio auth
  // (query token / connection_token / Bearer header). El dashboard registra las
  // URLs bajo /api/webhooks/..., y como es un plugin propio NO hereda el
  // internalTokenAuth del scope /api de más abajo (los hooks son encapsulados).
  await app.register(webhookRoutes, { prefix: '/api/webhooks' });

  // Compatibilidad: algunos webhooks de Unipile están configurados en su panel
  // con la URL sin el prefijo /api (p.ej. /webhooks/unipile/:clientId). Para no
  // perder eventos los aceptamos también bajo /webhooks. Mismo plugin, mismo auth.
  await app.register(webhookRoutes, { prefix: '/webhooks' });

  // OAuth de TiendaNube: público (lo pega el navegador / TiendaNube). La seguridad
  // la da el `state` firmado, no el internalTokenAuth. Por eso va fuera del scope /api.
  await app.register(tiendanubeOauthRoutes, { prefix: '/api/tiendanube' });

  // OAuth de MercadoLibre: público, misma lógica que TiendaNube. ML exige que el
  // redirect_uri sea estático, así que el client_id viaja en el `state` firmado.
  await app.register(mercadolibreOauthRoutes, { prefix: '/api/mercadolibre' });

  // OAuth de Google: público (lo pega el navegador / Google). Misma lógica que
  // TiendaNube: la seguridad la da el `state` firmado, por eso va fuera del scope /api.
  await app.register(googleOauthRoutes, { prefix: '/api/google' });

  // Callback de autorización de WooCommerce: público (lo llama el WordPress de la
  // tienda, server-to-server). La seguridad la da el state firmado que viaja como user_id.
  await app.register(woocommerceOauthRoutes, { prefix: '/api/woocommerce' });

  // Alta de WhatsApp Oficial (Zernio): público, misma lógica que MercadoLibre.
  await app.register(zernioOauthRoutes, { prefix: '/api/zernio' });

  // Tracking de Meta CAPI. `/track` es público (lo pega el navegador); `/server-event`
  // trae su propio internalTokenAuth por-ruta, por eso el plugin va fuera del scope /api.
  await app.register(metaCapiRoute, { prefix: '/api/tracking' });

  // Baja del reporte semanal: público (lo abre el destinatario desde el mail). La
  // seguridad la da el token firmado por usuario, por eso va fuera del scope /api.
  await app.register(weeklyReportUnsubscribeRoute, { prefix: '/api/weekly-report' });

  await app.register(
    async (api) => {
      api.addHook('onRequest', internalTokenAuth);
      await api.register(exampleRoute, { prefix: '/example' });
      await api.register(messagesRoute, { prefix: '/messages' });
      await api.register(adminFollowUpRoute, { prefix: '/admin' });
      await api.register(adminAccountLifecycleRoute, { prefix: '/admin' });
      await api.register(adminUsageBillingRoute, { prefix: '/admin' });
      await api.register(adminWeeklyReportRoute, { prefix: '/admin' });
      await api.register(adminAppointmentsRetentionRoute, { prefix: '/admin' });
      await api.register(tiendanubeRoutes, { prefix: '/tiendanube' });
      await api.register(shipnowRoutes, { prefix: '/shipnow' });
      await api.register(woocommerceRoutes, { prefix: '/woocommerce' });
      await api.register(toolsRoutes, { prefix: '/tools' });
      await api.register(mercadolibreRoutes, { prefix: '/mercadolibre' });
      await api.register(googleRoutes, { prefix: '/google' });
      await api.register(composioRoutes, { prefix: '/composio' });
      await api.register(agentsRoute, { prefix: '/agents' });
      await api.register(chatDocumentsRoutes, { prefix: '/chats' });
      await api.register(routineRunsRoutes, { prefix: '/chats' });
      await api.register(casesRoutes, { prefix: '/cases' });
      await api.register(caseConfigRoutes, { prefix: '/agents' });
      await api.register(routinesRoutes, { prefix: '/agents' });
      await api.register(appointmentsRoutes, { prefix: '/appointments' });
      await api.register(appointmentConfigRoutes, { prefix: '/agents' });
      await api.register(zernioRoutes, { prefix: '/zernio' });
    },
    { prefix: '/api' },
  );
}
