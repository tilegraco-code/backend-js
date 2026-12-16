import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentConfigSchema, patientFields } from '../schemas/appointment-config';
import { routineInputSchema } from '../schemas/routine';
import { applyBookingRoutines, bookingTemplate, withAskedData } from './booking-routine';
import { evaluatePatient } from './patient-data';
import { validateRoutine } from './routine-validator';

const config = appointmentConfigSchema.parse({
  template: 'health',
  identity: 'dni',
  modules: { coverage: true },
  professionals: [],
  services: [],
  coverage: { accepts_private: true, insurers: ['OSDE'] },
  patient_fields: [{ key: 'email', label: 'Email', type: 'string', required: true }],
  rules: {},
});
const keys = (c: typeof config) => patientFields(c).map((f) => f.key);

test('la rutina pre-armada es válida y pide lo del rubro', () => {
  const t = routineInputSchema.parse(bookingTemplate(config));
  assert.deepEqual(validateRoutine(t.definition, { nativeTools: new Set(['buscar_turnos', 'reservar_turno']), hasCoverage: true }), []);
  assert.deepEqual(t.definition.nodes.map((n) => n.id), [
    'inicio', 'que_necesita', 'horarios', 'datos', 'cobertura', 'reservar', 'confirmar',
  ]);
});

test('sin DNI ni coberturas cargadas no los pide', () => {
  const t = bookingTemplate({ ...config, template: 'beauty', identity: 'chat', coverage: { accepts_private: true, insurers: [] } });
  assert.equal(t.definition.nodes.some((n) => n.kind === 'coverage'), false);
  assert.equal(JSON.stringify(t).includes('"dni"'), false);
});

test('con una rutina que reserva, los datos salen de la rutina', () => {
  const def = bookingTemplate(config).definition;
  assert.deepEqual(keys(applyBookingRoutines(config, [def])), ['nombre', 'dni', 'cobertura', 'plan_cobertura', 'numero_afiliado']);
  const otra = { ...def, nodes: def.nodes.filter((n) => n.id !== 'reservar') };
  assert.equal(applyBookingRoutines(config, [otra]), config);
  assert.equal(applyBookingRoutines(config, []), config);
});

test('la reserva no exige lo que la rutina no pidió, y valida lo que sí', () => {
  const solo = withAskedData(config, ['nombre']);
  assert.deepEqual(evaluatePatient(solo, { nombre: 'Ana' }), { missing_data: [], invalid_data: [] });
  const conDni = withAskedData(config, ['nombre', 'dni']);
  assert.equal(evaluatePatient(conDni, { nombre: 'Ana', dni: '422540333' }).invalid_data.length, 1);
});
