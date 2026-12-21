import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('fetchItems usa /items/bulk y devuelve status_code por publicación', async () => {
  const { mercadolibreApiService } = await import('./mercadolibre-api.service');
  let url = '';
  globalThis.fetch = (async (u: string) => {
    url = String(u);
    return new Response(JSON.stringify([{ status_code: 200, body: { id: 'MLA1' } }, { status_code: 404, body: {} }]));
  }) as typeof fetch;
  const entries = await mercadolibreApiService.fetchItems(['MLA1', 'MLA2'], 't');
  assert.match(url, /\/items\/bulk\?ids=MLA1%2CMLA2$/);
  assert.deepEqual(entries.map((e) => e.status_code), [200, 404]);
});

test('fetchItems falla si ML cambia el formato, en vez de parecer una tienda vacía', async () => {
  const { mercadolibreApiService } = await import('./mercadolibre-api.service');
  globalThis.fetch = (async () => new Response(JSON.stringify([{ code: 200, body: { id: 'MLA1' } }]))) as typeof fetch;
  await assert.rejects(mercadolibreApiService.fetchItems(['MLA1'], 't'), /formato inesperado/);
});
