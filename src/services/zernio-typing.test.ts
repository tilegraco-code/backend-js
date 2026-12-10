import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';

const load = () => import('./zernio-webhook.service').then((m) => m.typingEnabled);

test('typingEnabled: default por canal cuando no hay valor guardado', async () => {
  const typingEnabled = await load();
  assert.equal(typingEnabled('WHATSAPP', null), false);
  assert.equal(typingEnabled('INSTAGRAM', null), true);
  assert.equal(typingEnabled('MESSENGER', null), true);
});

test('typingEnabled: el valor del canal pisa el default', async () => {
  const typingEnabled = await load();
  assert.equal(typingEnabled('WHATSAPP', true), true);
  assert.equal(typingEnabled('INSTAGRAM', false), false);
});

test('typingEnabled: TikTok y otros nunca', async () => {
  const typingEnabled = await load();
  assert.equal(typingEnabled('TIKTOK', true), false);
  assert.equal(typingEnabled('TIKTOK', null), false);
});
