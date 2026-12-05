import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSaleRules, pickSaleMessage } from './mercadolibre-sale-rules';

const zapas = { item: { id: 'MLA111', title: 'Zapatillas Running' } };
const remera = { item: { id: 'MLA222', title: 'Remera Algodón' } };
const gorra = { item: { id: 'MLA333', title: 'Gorra' } };

const rules = parseSaleRules([
  { item_id: 'MLA111', item_title: 'Zapatillas', action: 'template', template: '¡Gracias por las zapas, {comprador}!' },
  { item_id: 'mla222', action: 'skip' },
]);

test('sin regla para el item usa la default', () => {
  const d = pickSaleMessage([gorra], rules, 'Default {producto}');
  assert.deepEqual(d, { kind: 'send', template: 'Default {producto}', itemTitle: 'Gorra', source: 'default' });
});

test('la regla de la publicación gana sobre la default', () => {
  const d = pickSaleMessage([zapas], rules, 'Default');
  assert.equal(d.kind, 'send');
  assert.equal(d.kind === 'send' && d.template, '¡Gracias por las zapas, {comprador}!');
  assert.equal(d.kind === 'send' && d.source, 'rule');
  assert.equal(d.kind === 'send' && d.itemTitle, 'Zapatillas Running');
});

test('skip no manda nada aunque haya default (y el item_id no distingue mayúsculas)', () => {
  assert.deepEqual(pickSaleMessage([remera], rules, 'Default'), {
    kind: 'skip',
    reason: 'rule_skip',
    itemId: 'MLA222',
  });
});

test('con varios items gana el primero que tenga regla, y {producto} es ese item', () => {
  const d = pickSaleMessage([gorra, zapas, remera], rules, 'Default');
  assert.equal(d.kind === 'send' && d.itemTitle, 'Zapatillas Running');
});

test('sin regla ni default no se manda', () => {
  assert.deepEqual(pickSaleMessage([gorra], rules, '  '), { kind: 'skip', reason: 'no_template' });
});

test('se puede tener solo reglas, sin default', () => {
  assert.equal(pickSaleMessage([zapas], rules, null).kind, 'send');
});

test('parseSaleRules descarta basura', () => {
  assert.deepEqual(
    parseSaleRules([null, 'x', { item_id: '' }, { item_id: 'MLA1', action: 'template', template: ' ' }, { item_id: 'MLA2', action: 'otra' }]),
    [],
  );
  assert.deepEqual(parseSaleRules({}), []);
});
