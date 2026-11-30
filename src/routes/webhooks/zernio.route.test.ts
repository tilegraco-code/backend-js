import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';

// El plugin importa el cliente de Supabase, que exige estas variables al cargar.
// Estos casos no llegan a la base.
process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';
process.env.ZERNIO_WEBHOOK_SECRET = 'shh';

async function build() {
  const { zernioWebhookRoutes } = await import('./zernio.route');
  const app = Fastify();
  await app.register(zernioWebhookRoutes);
  return app;
}

function sign(body: string, secret = 'shh'): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

test('rechaza sin firma o con firma inválida', async () => {
  const app = await build();
  const body = JSON.stringify({ event: 'webhook.test', test: true });

  const noSig = await app.inject({
    method: 'POST',
    url: '/zernio',
    headers: { 'content-type': 'application/json' },
    payload: body,
  });
  assert.equal(noSig.statusCode, 401);

  const badSig = await app.inject({
    method: 'POST',
    url: '/zernio',
    headers: { 'content-type': 'application/json', 'x-zernio-signature': sign(body, 'otro') },
    payload: body,
  });
  assert.equal(badSig.statusCode, 401);
});

test('firma sobre el body crudo, no sobre el JSON re-serializado', async () => {
  const app = await build();
  // Espacios y orden que JSON.stringify no reproduciría.
  const body = '{ "test": true,   "event": "webhook.test" }';
  const res = await app.inject({
    method: 'POST',
    url: '/zernio',
    headers: { 'content-type': 'application/json', 'x-zernio-signature': sign(body) },
    payload: body,
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, skipped: 'test' });
});

test('eventos que no manejamos se aceptan sin error', async () => {
  const app = await build();
  const body = JSON.stringify({ event: 'message.read', id: 'evt_1' });
  const res = await app.inject({
    method: 'POST',
    url: '/zernio',
    headers: { 'content-type': 'application/json', 'x-zernio-signature': sign(body).toUpperCase() },
    payload: body,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().skipped, 'message.read');
});
