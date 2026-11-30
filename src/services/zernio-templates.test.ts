import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplateComponents,
  firstName,
  renderTemplate,
  summarizeTemplate,
  variableNumbers,
} from './zernio-templates.shape';

const base = { name: 'seguimiento_1', category: 'UTILITY' as const, language: 'es_AR' };

test('arma header, body con ejemplos y footer en el formato de Meta', () => {
  const r = buildTemplateComponents({
    ...base,
    header: 'Tilegra',
    body: 'Hola {{1}}, ¿pudiste ver lo de {{2}}?',
    footer: 'Respondé STOP para no recibir más',
    examples: ['Ana', 'tu pedido'],
  });
  assert.ok(r.ok);
  assert.deepEqual(r.components, [
    { type: 'header', format: 'text', text: 'Tilegra' },
    { type: 'body', text: 'Hola {{1}}, ¿pudiste ver lo de {{2}}?', example: { body_text: [['Ana', 'tu pedido']] } },
    { type: 'footer', text: 'Respondé STOP para no recibir más' },
  ]);
});

test('sin variables no manda example', () => {
  const r = buildTemplateComponents({ ...base, body: 'Seguimos a tu disposición.' });
  assert.ok(r.ok);
  assert.deepEqual(r.components, [{ type: 'body', text: 'Seguimos a tu disposición.' }]);
});

test('rechaza lo que Meta rechazaría', () => {
  const cases: [Parameters<typeof buildTemplateComponents>[0], RegExp][] = [
    [{ ...base, name: 'Seguimiento', body: 'Hola' }, /minúsculas/],
    [{ ...base, name: '1abc', body: 'Hola' }, /empezar con una letra/],
    [{ ...base, body: 'Hola {{2}} che', examples: ['a', 'b'] }, /consecutivas/],
    [{ ...base, body: '{{1}}, hola', examples: ['Ana'] }, /empezar ni terminar/],
    [{ ...base, body: 'Hola {{1}}', examples: ['Ana'] }, /empezar ni terminar/],
    [{ ...base, body: 'Hola {{1}}, ¿todo bien?', examples: [''] }, /ejemplo/],
    [{ ...base, header: 'Hola {{1}}', body: 'Hola', examples: [] }, /encabezado/],
    [{ ...base, language: 'xx', body: 'Hola' }, /Idioma/],
  ];
  for (const [input, re] of cases) {
    const r = buildTemplateComponents(input);
    assert.equal(r.ok, false, input.body);
    if (!r.ok) assert.match(r.error, re);
  }
});

test('resume el formato del listado (tipos en mayúsculas) y completa variables', () => {
  const s = summarizeTemplate({
    name: 'seguimiento_1',
    language: 'es_AR',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Tilegra' },
      { type: 'BODY', text: 'Hola {{1}}, ¿seguís interesado?' },
    ],
  });
  assert.equal(s.variables, 1);
  assert.equal(s.footer, null);
  assert.equal(renderTemplate(s, ['Ana']), 'Tilegra\n\nHola Ana, ¿seguís interesado?');
});

test('variables y primer nombre', () => {
  assert.deepEqual(variableNumbers('{{2}} y {{1}} y {{ 2 }}'), [1, 2]);
  assert.equal(firstName('Ana María López'), 'Ana');
  assert.equal(firstName('+5491100000000'), 'cliente');
  assert.equal(firstName('Usuario Desconocido'), 'cliente');
  assert.equal(firstName(null), 'cliente');
});
