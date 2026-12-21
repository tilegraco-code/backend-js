import assert from 'node:assert/strict';
import { test } from 'node:test';

// El cliente de Supabase se crea al importar el servicio; el test no toca la red.
process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';

test('el mensaje post-venta le pasa al Buddy el número de venta y el tope de caracteres', async () => {
  const { buildSaleInstructions } = await import('./mercadolibre.service');
  const text = buildSaleInstructions('2000012345678');
  assert.match(text, /2000012345678/);
  assert.match(text, /350 caracteres/);
});
