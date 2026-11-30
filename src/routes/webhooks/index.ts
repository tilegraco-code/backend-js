import { FastifyInstance } from 'fastify';
import { unipileWebhookRoutes } from './unipile.route';
import { evolutionWebhookRoutes } from './evolution.route';
import { mercadolibreWebhookRoutes } from './mercadolibre.route';
import { zernioWebhookRoutes } from './zernio.route';

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  await app.register(unipileWebhookRoutes);
  await app.register(evolutionWebhookRoutes);
  await app.register(mercadolibreWebhookRoutes);
  // Plugin propio: cambia el parser JSON (necesita el body crudo para la firma).
  await app.register(zernioWebhookRoutes);
}
