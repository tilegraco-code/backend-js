// Tests del cálculo de horarios de Turnos. Correr con `pnpm test`.
// Lo que se cuida: que nunca se ofrezca un horario fuera de atención, ocupado o demasiado
// cerca, y que las horas sean las del consultorio y no las del servidor.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { capPerDay, computeSlots, formatLocal, parseLocalDateTime, toLocalIso, zonedTimeToUtc } from './appointment-slots';
import { scheduleSchema } from '../schemas/appointment-config';

const TZ = 'America/Argentina/Buenos_Aires';
const schedule = scheduleSchema.parse({
  mon: [{ from: '09:00', to: '11:00' }],
  tue: [{ from: '09:00', to: '10:00' }, { from: '15:00', to: '16:00' }],
});
// Lunes 14/12/2026 08:00 en Buenos Aires.
const now = zonedTimeToUtc('2026-12-14', '08:00', TZ);
const base = { professional: { schedule }, durationMinutes: 30, fromDate: '2026-12-14', days: 2, now, minNoticeHours: 0, maxDaysAhead: 30, tz: TZ, busy: [] };
const horas = (slots: Date[]) => slots.map((s) => toLocalIso(s, TZ));

describe('zona horaria', () => {
  test('10:30 en Buenos Aires son las 13:30 UTC', () => {
    assert.equal(zonedTimeToUtc('2026-12-15', '10:30', TZ).toISOString(), '2026-12-15T13:30:00.000Z');
  });
  test('ida y vuelta', () => {
    const d = parseLocalDateTime('2026-12-15T10:30', TZ)!;
    assert.equal(toLocalIso(d, TZ), '2026-12-15T10:30');
    assert.equal(formatLocal(d, TZ), 'martes 15/12 10:30');
  });
});

describe('computeSlots', () => {
  test('arma los turnos dentro del horario de atención', () => {
    assert.deepEqual(horas(computeSlots(base)), [
      '2026-12-14T09:00', '2026-12-14T09:30', '2026-12-14T10:00', '2026-12-14T10:30',
      '2026-12-15T09:00', '2026-12-15T09:30', '2026-12-15T15:00', '2026-12-15T15:30',
    ]);
  });

  test('un turno que no entra entero en la franja no se ofrece', () => {
    assert.deepEqual(horas(computeSlots({ ...base, durationMinutes: 45, days: 1 })), ['2026-12-14T09:00', '2026-12-14T09:45']);
  });

  test('saca lo ocupado en el calendario, aunque se pise apenas', () => {
    const busy = [{ start: zonedTimeToUtc('2026-12-14', '09:20', TZ), end: zonedTimeToUtc('2026-12-14', '10:05', TZ) }];
    assert.deepEqual(horas(computeSlots({ ...base, days: 1, busy })), ['2026-12-14T10:30']);
  });

  test('un evento de día completo bloquea el día', () => {
    const busy = [{ start: zonedTimeToUtc('2026-12-14', '00:00', TZ), end: zonedTimeToUtc('2026-12-15', '00:00', TZ) }];
    assert.deepEqual(horas(computeSlots({ ...base, busy })).filter((h) => h.startsWith('2026-12-14')), []);
  });

  test('respeta la anticipación mínima', () => {
    assert.deepEqual(horas(computeSlots({ ...base, days: 1, minNoticeHours: 2 })), ['2026-12-14T10:00', '2026-12-14T10:30']);
  });

  test('no ofrece días pasados ni más allá del máximo', () => {
    assert.deepEqual(horas(computeSlots({ ...base, fromDate: '2026-12-13', days: 1 })), []);
    assert.deepEqual(horas(computeSlots({ ...base, days: 2, maxDaysAhead: 0 })).length, 4);
  });
});

test('capPerDay: el tope es por día, así que ningún día desaparece', () => {
  const day = (d: string, n: number) => Array.from({ length: n }, (_, i) => zonedTimeToUtc(d, `${String(8 + i).padStart(2, '0')}:00`, TZ));
  const r = capPerDay([...day('2026-12-16', 7), ...day('2026-12-17', 2), ...day('2026-12-21', 3)], 4, TZ);
  assert.deepEqual(r.partialDays, ['2026-12-16']);
  assert.deepEqual(horas(r.slots).map((h) => h.slice(0, 10)).filter((d) => d !== '2026-12-16'), [
    '2026-12-17', '2026-12-17', '2026-12-21', '2026-12-21', '2026-12-21',
  ]);
  assert.equal(horas(r.slots)[0], '2026-12-16T08:00');
  assert.equal(r.slots.length, 9);
});
