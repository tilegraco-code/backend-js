// Agenda de Turnos: valores por defecto de cumplimiento (fase 4c). Correr con `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentConfigSchema, DEFAULT_PRIVACY_NOTICE, isSensitive, patientFields } from './appointment-config';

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

// --- Módulos y rubros (docs/turnos-modulos-plan.md) -------------------------------------------

test('una agenda guardada antes de los módulos sigue igual: consultorio, DNI y todos los módulos de salud', () => {
  const c = appointmentConfigSchema.parse(base);
  assert.equal(c.template, 'health');
  assert.equal(c.identity, 'dni');
  assert.deepEqual(c.modules, { coverage: true, documents: true, privacy: true, records: false });
});

test('identificación por chat: no se pide DNI', () => {
  const c = appointmentConfigSchema.parse({ ...base, template: 'beauty', identity: 'chat', modules: {} });
  assert.deepEqual(patientFields(c).map((f) => f.key), ['nombre']);
  assert.equal(isSensitive(c), false);
});

test('sin el módulo de coberturas no se pregunta la cobertura aunque haya prepagas cargadas', () => {
  const c = appointmentConfigSchema.parse({
    ...base,
    modules: { coverage: false },
    coverage: { accepts_private: false, insurers: ['OSDE'] },
  });
  assert.deepEqual(patientFields(c).map((f) => f.key), ['nombre', 'dni']);
});

test('con el módulo de coberturas hay que aceptar alguna', () => {
  const r = appointmentConfigSchema.safeParse({ ...base, modules: { coverage: true }, coverage: { accepts_private: false, insurers: [] } });
  assert.equal(r.success, false);
});

test('documentos prendido marca la agenda como sensible aunque no sea de salud', () => {
  const c = appointmentConfigSchema.parse({ ...base, template: 'services', identity: 'chat', modules: { documents: true } });
  assert.equal(isSensitive(c), true);
});
