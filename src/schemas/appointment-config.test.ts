// Agenda de Turnos: valores por defecto de cumplimiento (fase 4c). Correr con `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentConfigSchema, DEFAULT_PRIVACY_NOTICE, patientFields } from './appointment-config';

const base = {
  professionals: [{ key: 'dra', label: 'Dra. Gómez', calendar_id: 'primary', schedule: { mon: [{ from: '09:00', to: '12:00' }] } }],
  services: [{ key: 'consulta', label: 'Consulta', duration_minutes: 30 }],
  coverage: { accepts_private: true, insurers: [] },
  rules: {},
};

test('sin configurar: aviso de privacidad, 90 días de retención y sin recibir documentos', () => {
  const c = appointmentConfigSchema.parse(base);
  assert.equal(c.privacy_notice, DEFAULT_PRIVACY_NOTICE);
  assert.equal(c.retention_days, 90);
  assert.equal(c.accepts_documents, false);
});

test('la retención tiene un mínimo de una semana', () => {
  assert.equal(appointmentConfigSchema.safeParse({ ...base, retention_days: 1 }).success, false);
});

test('solo particular: no se pregunta la cobertura', () => {
  const keys = patientFields(appointmentConfigSchema.parse(base)).map((f) => f.key);
  assert.deepEqual(keys, ['nombre', 'dni']);
});

test('un dato extra no puede pisar uno fijo', () => {
  const r = appointmentConfigSchema.safeParse({ ...base, patient_fields: [{ key: 'dni', label: 'Documento' }] });
  assert.equal(r.success, false);
});
