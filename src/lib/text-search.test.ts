import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterByQuery, searchByQuery } from './text-search';

const items = [{ title: 'Vaso Taza Café Doble Vidrio' }, { title: 'Balanza Digital Café' }];

test('los conectores no cuentan: "tazas de cafe" encuentra "Taza Café"', () => {
  assert.deepEqual(filterByQuery(items, 'tazas de cafe'), [items[0]]);
});

test('las demás palabras siguen siendo obligatorias', () => {
  assert.equal(filterByQuery(items, 'tazas de ceramica').length, 0);
});

const catalogo = [
  { name: 'Masajeador de madera con puntos sobresalientes' },
  { name: 'Masajeador pistola' },
  { name: 'Rodillo de masaje de madera CURVO' },
  { name: 'Faja lumbar' },
];

test('searchByQuery: si algo tiene todas las palabras, no hay plan B', () => {
  assert.deepEqual(searchByQuery(catalogo, 'masajeador madera'), { items: [catalogo[0]], partial: false });
});

test('searchByQuery: "eléctricos o de madera" cae a los que coinciden con más palabras', () => {
  const r = searchByQuery(catalogo, 'masajeadores eléctricos o de madera');
  assert.equal(r.partial, true);
  assert.deepEqual(r.items, [catalogo[0]]);
});

test('searchByQuery: sin ninguna coincidencia devuelve vacío y no parcial', () => {
  assert.deepEqual(searchByQuery(catalogo, 'silla ruedas'), { items: [], partial: false });
});

test('searchByQuery: una sola palabra sigue siendo estricta', () => {
  assert.deepEqual(searchByQuery(catalogo, 'electrico'), { items: [], partial: false });
});

test('filterByQuery sigue estricto (MercadoLibre filtra de a un item)', () => {
  assert.equal(filterByQuery([catalogo[0]], 'masajeador electrico').length, 0);
});
