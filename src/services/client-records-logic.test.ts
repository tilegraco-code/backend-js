// Fichas (módulo de la agenda de Turnos): completar la reserva desde la ficha. `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentConfigSchema } from '../schemas/appointment-config';
import { fillFromRecord, mergeRecordData, recordData, sameName } from './client-records-logic';

const config = appointmentConfigSchema.parse({
  modules: { coverage: true, records: true },
  identity: 'dni',
  professionals: [{ key: 'dra', label: 'Dra. Gómez', calendar_id: 'primary', schedule: {} }],
  services: [{ key: 'consulta', label: 'Consulta', duration_minutes: 30 }],
  coverage: { accepts_private: true, insurers: ['OSDE'] },
  patient_fields: [{ key: 'nacimiento', label: 'Fecha de nacimiento', type: 'date' }],
  rules: {},
});

test('completa lo que falta desde la ficha, sin pisar lo que dijo', () => {
  const rec = { name: 'Ana Pérez', dni: '30111222', data: { cobertura: 'OSDE', nacimiento: '1990-02-03' } };
  const out = fillFromRecord(config, { dni: '30111222', nombre: 'Ana P.' }, rec);
  assert.deepEqual(out, { cobertura: 'OSDE', nacimiento: '1990-02-03' });
});

test('una cobertura que ya no se acepta no se completa sola', () => {
  const rec = { name: 'Ana', dni: '30111222', data: { cobertura: 'Galeno' } };
  assert.equal(fillFromRecord(config, { dni: '30111222' }, rec).cobertura, undefined);
});

test('lo nuevo pisa y lo vacío no borra', () => {
  assert.deepEqual(mergeRecordData({ a: '1', b: '2' }, { a: '3', b: '' }), { a: '3', b: '2' });
  assert.deepEqual(recordData({ nombre: 'x', dni: '1', cobertura: 'OSDE' }), { cobertura: 'OSDE' });
});

test('mismo nombre sin importar tildes ni mayúsculas', () => {
  assert.equal(sameName('José Pérez', 'jose  perez'), true);
  assert.equal(sameName('José', 'Josefina'), false);
  assert.equal(sameName('', ''), false);
});
