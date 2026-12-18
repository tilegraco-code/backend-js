import { test, before } from 'node:test';
import assert from 'node:assert/strict';

// usage-billing.service importa el cliente de Supabase, que exige estas variables al cargarse.
process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';

let svc: typeof import('./usage-billing.service');
before(async () => {
  svc = await import('./usage-billing.service');
});
const calendarMonthRangeAR = (y: number, m: number) => svc.calendarMonthRangeAR(y, m);
const computeOverage = (u: number, i: number) => svc.computeOverage(u, i);
const previousCalendarMonth = (d: Date) => svc.previousCalendarMonth(d);

test('previousCalendarMonth: el cron del 1/1 14:00 UTC factura diciembre en hora AR', () => {
  const r = previousCalendarMonth(new Date('2027-01-01T14:00:00Z'));
  assert.equal(r.period, '2026-12');
  assert.equal(r.from.toISOString(), '2026-12-01T03:00:00.000Z');
  assert.equal(r.to.toISOString(), '2027-01-01T03:00:00.000Z');
});

test('previousCalendarMonth: el 1/1 a la 01:00 UTC en AR todavía es 31/12 → factura noviembre', () => {
  assert.equal(previousCalendarMonth(new Date('2027-01-01T01:00:00Z')).period, '2026-11');
});

test('calendarMonthRangeAR: enero cruza de año bien', () => {
  const r = calendarMonthRangeAR(2027, 1);
  assert.equal(r.period, '2027-01');
  assert.equal(r.from.toISOString(), '2027-01-01T03:00:00.000Z');
  assert.equal(r.to.toISOString(), '2027-02-01T03:00:00.000Z');
});

test('computeOverage: Chipotek (1 inbox, 224 usos) no tiene excedente', () => {
  assert.deepEqual(computeOverage(224, 1), { includedUses: 1750, billableUses: 0, amountArs: 0 });
});

test('computeOverage: 2 inboxes, 4000 usos → 500 excedentes a $34', () => {
  assert.deepEqual(computeOverage(4000, 2), { includedUses: 3500, billableUses: 500, amountArs: 17000 });
});
