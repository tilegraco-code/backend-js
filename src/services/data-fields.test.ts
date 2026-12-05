// Tests del motor de datos compartido (casos y, después, turnos). Correr con `pnpm test`.
// El evaluador de casos ya cubre los mismos caminos a través de evaluateCase; acá se prueba el
// motor solo, que es como lo va a usar Turnos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDataFields } from './data-fields';
import { dataFieldsSchema } from '../schemas/data-fields';

const campos = dataFieldsSchema.parse([
  { key: 'nombre', label: 'Nombre' },
  { key: 'dni', label: 'DNI', type: 'number' },
  { key: 'nacimiento', label: 'Fecha de nacimiento', type: 'date' },
  { key: 'cobertura', label: 'Cobertura', type: 'enum', options: ['OSDE', 'Particular'] },
  { key: 'afiliado', label: 'Número de afiliado', required: false },
]);

describe('evaluateDataFields', () => {
  test('sin datos: faltan los obligatorios, no los opcionales', () => {
    const ev = evaluateDataFields(campos, {});
    assert.deepEqual(ev.missing_data.map((m) => m.key), ['nombre', 'dni', 'nacimiento', 'cobertura']);
    assert.deepEqual(ev.invalid_data, []);
  });

  test('lee los valores como se escriben a mano', () => {
    const ev = evaluateDataFields(campos, {
      nombre: 'Ana',
      dni: '12.345.678',
      nacimiento: '10/09/1990',
      cobertura: 'osde',
    });
    assert.deepEqual(ev, { missing_data: [], invalid_data: [] });
  });

  test('marca los inválidos con un mensaje', () => {
    const ev = evaluateDataFields(campos, { nombre: 'Ana', dni: 'abc', nacimiento: '31/02/1990', cobertura: 'IOMA' });
    assert.deepEqual(ev.invalid_data.map((i) => i.key), ['dni', 'nacimiento', 'cobertura']);
    assert.match(ev.invalid_data[2].message, /OSDE, Particular/);
  });

  test('las opciones viajan en el faltante para que el Buddy las ofrezca', () => {
    const ev = evaluateDataFields(campos, { nombre: 'Ana', dni: '1', nacimiento: '1990-09-10' });
    assert.deepEqual(ev.missing_data, [{ key: 'cobertura', label: 'Cobertura', type: 'enum', options: ['OSDE', 'Particular'] }]);
  });
});

describe('dataFieldsSchema', () => {
  test('rechaza claves repetidas', () => {
    const r = dataFieldsSchema.safeParse([{ key: 'dni', label: 'DNI' }, { key: 'dni', label: 'Documento' }]);
    assert.equal(r.success, false);
  });
});
