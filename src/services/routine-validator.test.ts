// Tests del validador de rutinas. Correr con `pnpm test`.
//
// Lo que se cuida: que nunca se guarde una rutina que el ejecutor no pueda recorrer de punta a
// punta (paso sin salida definida, condición con una sola rama, dato usado antes de juntarlo,
// círculo). Un error acá es un cliente trabado a mitad de una rutina.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validateRoutine } from './routine-validator';
import { routineDefinitionSchema, routineInputSchema, type RoutineDefinition } from '../schemas/routine';

/** La rutina del plan: pedir producto → buscar → stock → ¿hay? → cotizar/responder o delegar. */
function cotizacion(): RoutineDefinition {
  return routineDefinitionSchema.parse({
    nodes: [
      { id: 'inicio', kind: 'start' },
      { id: 'producto', kind: 'ask', var: 'producto', label: 'Producto y cantidad' },
      { id: 'buscar', kind: 'tool', tool_id: 1, save_as: 'busqueda' },
      { id: 'stock', kind: 'tool', tool_id: 2, save_as: 'stock' },
      { id: 'hay', kind: 'condition', mode: 'rule', var: 'stock.cantidad', op: 'gt', value: 0 },
      { id: 'cotizar', kind: 'tool', tool_id: 3, save_as: 'cotizacion' },
      { id: 'responder', kind: 'reply', instruction: 'Pasale la cotización con el precio final' },
      { id: 'delegar', kind: 'handoff', reason: 'Sin stock' },
    ],
    edges: [
      { from: 'inicio', to: 'producto' },
      { from: 'producto', to: 'buscar' },
      { from: 'buscar', to: 'stock' },
      { from: 'stock', to: 'hay' },
      { from: 'hay', to: 'cotizar', branch: 'yes' },
      { from: 'hay', to: 'delegar', branch: 'no' },
      { from: 'cotizar', to: 'responder' },
    ],
  });
}

function messages(def: RoutineDefinition, toolIds?: number[]) {
  return validateRoutine(def, toolIds ? { toolIds: new Set(toolIds) } : {}).map((i) => i.message);
}

describe('validateRoutine', () => {
  test('la rutina de cotización es válida', () => {
    assert.deepEqual(messages(cotizacion(), [1, 2, 3]), []);
  });

  test('una rutina mínima (inicio → delegar) es válida', () => {
    const def = routineDefinitionSchema.parse({
      nodes: [{ id: 's', kind: 'start' }, { id: 'h', kind: 'handoff' }],
      edges: [{ from: 's', to: 'h' }],
    });
    assert.deepEqual(messages(def), []);
  });

  test('sin inicio o con dos inicios', () => {
    const sin = cotizacion();
    sin.nodes = sin.nodes.filter((n) => n.kind !== 'start');
    sin.edges = sin.edges.filter((e) => e.from !== 'inicio');
    assert.ok(messages(sin).includes('La rutina necesita un paso de inicio'));

    const dos = cotizacion();
    dos.nodes.push({ id: 'inicio2', kind: 'start' });
    assert.ok(messages(dos).includes('La rutina tiene más de un inicio'));
  });

  test('condición con una sola rama', () => {
    const def = cotizacion();
    def.edges = def.edges.filter((e) => e.branch !== 'no');
    const ms = messages(def);
    assert.ok(ms.some((m) => m.includes('exactamente una salida "sí" y una "no"')));
    // y el delegar quedó suelto
    assert.ok(ms.some((m) => m.includes('«Delegar a un humano» no está conectado al inicio')));
  });

  test('un paso con dos salidas sin rama', () => {
    const def = cotizacion();
    def.edges.push({ from: 'producto', to: 'stock' });
    assert.ok(messages(def).some((m) => m.includes('«Pedir dato: Producto y cantidad» tiene más de una salida')));
  });

  test('delegar no puede tener pasos después', () => {
    const def = cotizacion();
    def.nodes.push({ id: 'despues', kind: 'reply', instruction: 'x' });
    def.edges.push({ from: 'delegar', to: 'despues' });
    assert.ok(messages(def).some((m) => m.includes('termina la rutina')));
  });

  test('la tool puede tener una salida "si falla"; la condición no', () => {
    const ok = cotizacion();
    ok.edges.push({ from: 'cotizar', to: 'delegar', branch: 'error' });
    assert.deepEqual(messages(ok), []);

    const mal = cotizacion();
    mal.edges.push({ from: 'hay', to: 'responder', branch: 'error' });
    assert.ok(messages(mal).some((m) => m.includes('exactamente una salida "sí" y una "no"')));
  });

  test('círculos', () => {
    const def = cotizacion();
    def.edges.push({ from: 'responder', to: 'producto' });
    assert.ok(messages(def).some((m) => m.includes('forma un círculo')));
  });

  test('volver al inicio', () => {
    const def = cotizacion();
    def.edges.push({ from: 'responder', to: 'inicio' });
    assert.ok(messages(def).includes('Ninguna flecha puede volver al inicio'));
  });

  test('flecha a un paso que no existe', () => {
    const def = cotizacion();
    def.edges.push({ from: 'responder', to: 'fantasma' });
    assert.ok(messages(def).includes('Una flecha apunta a un paso que no existe'));
  });

  test('ids repetidos', () => {
    const def = cotizacion();
    def.nodes.push({ id: 'responder', kind: 'reply', instruction: 'otra' });
    assert.ok(messages(def).some((m) => m.includes('mismo id')));
  });

  test('dato usado antes de juntarlo', () => {
    const def = cotizacion();
    // La condición mira "cotizacion", que se calcula DESPUÉS.
    const hay = def.nodes.find((n) => n.id === 'hay')!;
    Object.assign(hay, { var: 'cotizacion.total' });
    assert.ok(messages(def).some((m) => m.includes('antes de juntarlo')));
  });

  test('dato que ningún paso junta', () => {
    const def = cotizacion();
    const hay = def.nodes.find((n) => n.id === 'hay')!;
    Object.assign(hay, { var: 'precio' });
    assert.ok(messages(def).some((m) => m.includes('ningún paso lo junta')));
  });

  test('dos pasos guardan el mismo dato', () => {
    const def = cotizacion();
    const cotizar = def.nodes.find((n) => n.id === 'cotizar')!;
    Object.assign(cotizar, { save_as: 'stock' });
    assert.ok(messages(def).some((m) => m.includes('ya lo guarda otro paso')));
  });

  test('regla: valor obligatorio, prohibido o numérico según el operador', () => {
    const sinValor = cotizacion();
    Object.assign(sinValor.nodes.find((n) => n.id === 'hay')!, { value: undefined });
    assert.ok(messages(sinValor).some((m) => m.includes('necesita un valor')));

    const vacio = cotizacion();
    Object.assign(vacio.nodes.find((n) => n.id === 'hay')!, { op: 'empty' });
    assert.ok(messages(vacio).some((m) => m.includes('no lleva valor')));

    const texto = cotizacion();
    Object.assign(texto.nodes.find((n) => n.id === 'hay')!, { value: 'cero' });
    assert.ok(messages(texto).some((m) => m.includes('tiene que ser un número')));
  });

  test('condición por pregunta no necesita datos previos', () => {
    const def = routineDefinitionSchema.parse({
      nodes: [
        { id: 's', kind: 'start' },
        { id: 'c', kind: 'condition', mode: 'question', question: '¿El cliente está enojado?' },
        { id: 'h', kind: 'handoff' },
        { id: 'r', kind: 'reply', instruction: 'Respondé normal' },
      ],
      edges: [
        { from: 's', to: 'c' },
        { from: 'c', to: 'h', branch: 'yes' },
        { from: 'c', to: 'r', branch: 'no' },
      ],
    });
    assert.deepEqual(messages(def), []);
  });

  test('herramienta que el Buddy no tiene', () => {
    assert.ok(messages(cotizacion(), [1, 2]).some((m) => m.includes('no tiene conectada')));
  });

  test('acción de Composio: tiene que estar elegida en el Buddy', () => {
    const def = cotizacion();
    const stock = def.nodes.find((n) => n.id === 'stock')!;
    Object.assign(stock, { tool_id: undefined, composio_slug: 'GOOGLESHEETS_BATCH_GET' });
    const ok = validateRoutine(def, { toolIds: new Set([1, 3]), composioSlugs: new Set(['GOOGLESHEETS_BATCH_GET']) });
    assert.deepEqual(ok, []);
    const mal = validateRoutine(def, { toolIds: new Set([1, 3]), composioSlugs: new Set() });
    assert.ok(mal.some((i) => i.message.includes('no tiene conectada')));
  });

  test('el paso de herramienta lleva tool_id o composio_slug, no los dos ni ninguno', () => {
    const base = { id: 't', kind: 'tool', save_as: 'x' };
    const parse = (extra: object) =>
      routineDefinitionSchema.safeParse({
        nodes: [{ id: 's', kind: 'start' }, { ...base, ...extra }],
        edges: [{ from: 's', to: 't' }],
      }).success;
    assert.equal(parse({ tool_id: 1 }), true);
    assert.equal(parse({ composio_slug: 'GMAIL_SEND_EMAIL' }), true);
    assert.equal(parse({}), false);
    assert.equal(parse({ tool_id: 1, composio_slug: 'GMAIL_SEND_EMAIL' }), false);
  });
});

describe('routineInputSchema', () => {
  test('nombre de dato inválido', () => {
    const r = routineInputSchema.safeParse({
      name: 'X',
      trigger: 'Cuando…',
      definition: {
        nodes: [{ id: 's', kind: 'start' }, { id: 'a', kind: 'ask', var: 'Número Pedido', label: 'Pedido' }],
        edges: [{ from: 's', to: 'a' }],
      },
    });
    assert.equal(r.success, false);
  });

  test('enabled por defecto en true', () => {
    const r = routineInputSchema.parse({ name: 'X', trigger: 'Cuando…', definition: cotizacion() });
    assert.equal(r.enabled, true);
  });
});

describe('varios datos por paso y {{dato}} en los textos', () => {
  const contacto = (instruction: string, afterAsk = true) =>
    routineDefinitionSchema.parse({
      nodes: [
        { id: 'inicio', kind: 'start' },
        {
          id: 'datos',
          kind: 'ask',
          fields: [
            { var: 'nombre', label: 'Nombre' },
            { var: 'email', label: 'Email', type: 'email' },
          ],
        },
        { id: 'mail', kind: 'tool', composio_slug: 'GMAIL_SEND_EMAIL', instruction, save_as: 'envio' },
        { id: 'fin', kind: 'handoff', message: 'Gracias {{nombre}}, te escribimos a {{email}}' },
      ],
      edges: afterAsk
        ? [{ from: 'inicio', to: 'datos' }, { from: 'datos', to: 'mail' }, { from: 'mail', to: 'fin' }]
        : [{ from: 'inicio', to: 'mail' }, { from: 'mail', to: 'datos' }, { from: 'datos', to: 'fin' }],
    });

  test('un paso junta varios datos y los textos los usan después', () => {
    assert.deepEqual(messages(contacto('Mandame un mail con {{nombre}} y {{email}}')), []);
  });

  test('la forma vieja (un dato suelto) se pasa a fields', () => {
    const d = cotizacion().nodes.find((n) => n.kind === 'ask');
    assert.deepEqual(d && d.kind === 'ask' ? d.fields.map((f) => f.var) : [], ['producto']);
  });

  test('un {{dato}} que nadie junta, o que se junta después, es un error', () => {
    assert.match(messages(contacto('Mandale a {{telefono}}')).join(' '), /usa \{\{telefono\}\}, pero ningún paso/);
    assert.match(messages(contacto('Con {{nombre}}', false)).join(' '), /usa \{\{nombre\}\} antes de juntarlo/);
  });

  test('un paso sin datos no se guarda', () => {
    const r = routineDefinitionSchema.safeParse({ nodes: [{ id: 'i', kind: 'start' }, { id: 'a', kind: 'ask', fields: [] }], edges: [] });
    assert.equal(r.success, false);
  });
});

describe('turnos en una rutina', () => {
  const turno = () =>
    routineDefinitionSchema.parse({
      nodes: [
        { id: 'inicio', kind: 'start' },
        { id: 'buscar', kind: 'tool', native_tool: 'buscar_turnos', save_as: 'horarios' },
        { id: 'cobertura', kind: 'coverage' },
        { id: 'reservar', kind: 'tool', native_tool: 'reservar_turno', save_as: 'turno' },
        { id: 'fin', kind: 'reply', instruction: 'Confirmale el turno, con {{cobertura}} {{numero_afiliado}}' },
      ],
      edges: [
        { from: 'inicio', to: 'buscar' },
        { from: 'buscar', to: 'cobertura' },
        { from: 'cobertura', to: 'reservar' },
        { from: 'reservar', to: 'fin' },
      ],
    });
  const nativeTools = new Set(['buscar_turnos', 'reservar_turno']);

  test('vale con agenda y coberturas cargadas', () => {
    assert.deepEqual(validateRoutine(turno(), { nativeTools, hasCoverage: true }), []);
  });
  test('sin coberturas en la Agenda lo dice', () => {
    const r = validateRoutine(turno(), { nativeTools, hasCoverage: false });
    assert.equal(r.length, 1);
    assert.match(r[0].message, /cargalas en ese mismo paso/);
  });
  test('un Buddy que no es de Turnos no puede usar esas herramientas', () => {
    assert.equal(validateRoutine(turno(), { nativeTools: new Set(), hasCoverage: true }).length, 2);
  });
  test('un paso usa una sola herramienta', () => {
    const def = { nodes: [{ id: 'a', kind: 'start' }, { id: 'b', kind: 'tool', native_tool: 'buscar_turnos', tool_id: 1, save_as: 'x' }], edges: [] };
    assert.equal(routineDefinitionSchema.safeParse(def).success, false);
  });
});
