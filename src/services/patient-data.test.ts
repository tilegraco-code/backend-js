import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentConfigSchema } from '../schemas/appointment-config';
import { fillFromRecord, mergeRecordData } from './client-records-logic';
import { cleanExtra, evaluatePatient, labelFromKey } from './patient-data';

const config = appointmentConfigSchema.parse({
  modules: { coverage: true },
  professionals: [],
  services: [],
  coverage: { accepts_private: true, insurers: ['OSDE', 'ACCORD'] },
  rules: {},
});
const base = { nombre: 'Pedro Sanchez', dni: '50543923' };
const keys = (xs: { key: string }[]) => xs.map((x) => x.key);

test('«Accord 201»: el plan no pasa como número de afiliado', () => {
  assert.deepEqual(keys(evaluatePatient(config, { ...base, cobertura: 'Accord', numero_afiliado: '201' }).invalid_data), ['numero_afiliado']);
  assert.deepEqual(keys(evaluatePatient(config, { ...base, cobertura: 'Accord', plan_cobertura: '201' }).missing_data), ['numero_afiliado']);
});

test('con plan y afiliado está completo; el plan es opcional', () => {
  for (const extra of [{ plan_cobertura: '201' }, {}]) {
    const ev = evaluatePatient(config, { ...base, cobertura: 'ACCORD', numero_afiliado: '20990354', ...extra });
    assert.deepEqual(ev, { missing_data: [], invalid_data: [] });
  }
});

test('el mismo número en plan y afiliado se rechaza', () => {
  const ev = evaluatePatient(config, { ...base, cobertura: 'ACCORD', plan_cobertura: '20100', numero_afiliado: '20100' });
  assert.deepEqual(keys(ev.invalid_data), ['numero_afiliado']);
});

test('particular no necesita número de afiliado', () => {
  assert.deepEqual(evaluatePatient(config, { ...base, cobertura: 'particular' }), { missing_data: [], invalid_data: [] });
});

test('al cambiar de cobertura no se arrastran el plan ni el afiliado de la ficha', () => {
  const data = { cobertura: 'ACCORD', plan_cobertura: '201', numero_afiliado: '20990354' };
  const rec = { name: base.nombre, dni: base.dni, data };
  assert.deepEqual(fillFromRecord(config, { ...base, cobertura: 'OSDE' }, rec), {});
  assert.deepEqual(fillFromRecord(config, { ...base, cobertura: 'Accord' }, rec), { plan_cobertura: '201', numero_afiliado: '20990354' });
  assert.deepEqual(mergeRecordData(data, { cobertura: 'Particular' }), { cobertura: 'Particular' });
});

test('el DNI tiene 7 u 8 cifras', () => {
  const inv = (dni: string) => keys(evaluatePatient(config, { ...base, dni, cobertura: 'Particular' }).invalid_data);
  assert.deepEqual(inv('422540333'), ['dni']);
  assert.deepEqual(inv('42.254.033'), []);
  assert.deepEqual(inv('5054392'), []);
});

test('datos extra de una rutina: se guardan, sin pisar los que se validan', () => {
  const extra = cleanExtra(config, { fecha_de_nacimiento: ' 1990-01-02 ', dni: '1', numero_afiliado: '201', 'Clave mala': 'x', vacio: '' });
  assert.deepEqual(extra, { fecha_de_nacimiento: '1990-01-02' });
  assert.equal(labelFromKey('fecha_de_nacimiento'), 'Fecha de nacimiento');
});
