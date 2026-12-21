import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterByQuery } from './text-search';

const items = [{ title: 'Vaso Taza Café Doble Vidrio' }, { title: 'Balanza Digital Café' }];

test('los conectores no cuentan: "tazas de cafe" encuentra "Taza Café"', () => {
  assert.deepEqual(filterByQuery(items, 'tazas de cafe'), [items[0]]);
});

test('las demás palabras siguen siendo obligatorias', () => {
  assert.equal(filterByQuery(items, 'tazas de ceramica').length, 0);
});
