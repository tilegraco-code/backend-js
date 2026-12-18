import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  brokenInboxes,
  formatDelta,
  formatWeekLabel,
  hasActivity,
  renderWeeklyReport,
  showCases,
  weekRange,
  type WeeklyMetrics,
} from './weekly-report.email';
import { signUnsubscribeToken, verifyUnsubscribeToken } from '../lib/unsubscribe-token';

function emptyMetrics(): WeeklyMetrics {
  return {
    totals: {
      conversations: 0,
      new_contacts: 0,
      incoming_messages: 0,
      buddy_replies: 0,
      escalations: 0,
      cases_opened: 0,
      cases_completed: 0,
    },
    cases_enabled: false,
    buddies: [],
    channels: [],
    ml_questions: { received: 0, answered_ai: 0, answered_seller: 0, needs_human: 0 },
    comments: [],
    pending: { human_chats: 0, ml_questions: 0 },
    inboxes: [],
    usage: { month_start: '2026-11-01T03:00:00+00:00', uses: 0, billable_inboxes: 0 },
  };
}

test('weekRange: el lunes 9 AR reporta la semana lunes–domingo anterior', () => {
  // Lunes 30/11/2026 12:00 UTC = 9:00 AR.
  const r = weekRange(new Date('2026-11-30T12:00:00Z'));
  assert.equal(r.weekStart, '2026-11-23');
  assert.equal(r.from.toISOString(), '2026-11-23T03:00:00.000Z');
  assert.equal(r.to.toISOString(), '2026-11-30T03:00:00.000Z');
  // Martes: sigue siendo la misma semana (la última completa).
  assert.equal(weekRange(new Date('2026-12-01T15:00:00Z')).weekStart, '2026-11-23');
});

test('weekRange: domingo 23:30 AR (ya lunes en UTC) todavía es la semana en curso', () => {
  // Domingo 29/11 23:30 AR = lunes 30/11 02:30 UTC → la última semana completa es la del 16.
  const r = weekRange(new Date('2026-11-30T02:30:00Z'));
  assert.equal(r.weekStart, '2026-11-16');
});

test('weekRange: con week_start explícito; rechaza un día que no es lunes', () => {
  const r = weekRange(new Date(), '2026-11-23');
  assert.equal(r.from.toISOString(), '2026-11-23T03:00:00.000Z');
  assert.equal(r.to.toISOString(), '2026-11-30T03:00:00.000Z');
  assert.throws(() => weekRange(new Date(), '2026-11-24'), /lunes/);
});

test('formatWeekLabel: mismo mes y cruce de mes/año', () => {
  assert.equal(formatWeekLabel('2026-11-23'), '23 al 29 de noviembre');
  assert.equal(formatWeekLabel('2026-12-28'), '28 de diciembre al 3 de enero');
});

test('formatDelta: sin base no hay porcentaje; derivadas en alza se pintan en rojo', () => {
  assert.equal(formatDelta(5, 0), null);
  assert.equal(formatDelta(5, undefined), null);
  assert.match(formatDelta(12, 10)!.text, /▲ 20%/);
  assert.match(formatDelta(8, 10)!.text, /▼ 20%/);
  assert.match(formatDelta(10, 10)!.text, /igual/);
  assert.equal(formatDelta(12, 10, false)!.color, '#c0392b');
  assert.equal(formatDelta(12, 10)!.color, '#888888');
  assert.match(formatDelta(1001, 1000)!.text, /<1%/);
});

test('hasActivity: semana vacía no manda; una pregunta de ML sí', () => {
  const m = emptyMetrics();
  assert.equal(hasActivity(m), false);
  m.ml_questions.received = 1;
  assert.equal(hasActivity(m), true);
});

test('brokenInboxes: los suspendidos no se avisan (los cortamos nosotros)', () => {
  const base = { name: 'x', provider: 'WHATSAPP', source: 'zernio', status: 'active', account_status: 'connected', suspended: false };
  const out = brokenInboxes([
    base,
    { ...base, name: 'caido', account_status: 'disconnected' },
    { ...base, name: 'cortado', status: 'inactive', account_status: 'disconnected', suspended: true },
  ]);
  assert.deepEqual(out.map((i) => i.name), ['caido']);
});

test('renderWeeklyReport: arma buddies, canales, pendientes y escapa HTML', () => {
  const m = emptyMetrics();
  m.totals = { ...m.totals, conversations: 40, new_contacts: 30, buddy_replies: 90, escalations: 4 };
  m.buddies = [
    {
      workflow_id: 1,
      name: 'Ventas <b>',
      conversations: 40,
      new_contacts: 30,
      buddy_replies: 90,
      escalations: 4,
      cases_opened: 2,
      cases_completed: 1,
      cases_by_type: [{ label: 'Reclamo', count: 2 }],
      ml_questions_answered: 0,
    },
  ];
  m.channels = [{ provider: 'INSTAGRAM', conversations: 40, new_contacts: 30, incoming_messages: 120, escalations: 4 }];
  m.pending.human_chats = 3;
  m.usage = { ...m.usage, uses: 4000, billable_inboxes: 2 };

  const prev = emptyMetrics();
  prev.totals.conversations = 20;

  const { subject, html } = renderWeeklyReport({
    company: 'Acme & Co',
    weekStart: '2026-11-23',
    current: m,
    previous: prev,
    includedUsesPerInbox: 1750,
    unsubscribeUrl: 'https://api.example.com/api/weekly-report/unsubscribe?t=abc',
  });

  assert.equal(subject, 'Tu semana en Tilegra: 23 al 29 de noviembre');
  assert.match(html, /Acme &amp; Co/);
  assert.match(html, /Ventas &lt;b&gt;/);
  assert.match(html, /Instagram/);
  assert.match(html, /3 conversaciones esperan/);
  assert.match(html, /▲ 100% vs\. semana anterior/);
  assert.match(html, /Superaste los usos incluidos del mes \(4\.000 de 3\.500\)/);
  assert.match(html, /Casos: Reclamo 2/);
  assert.match(html, /10% de las conversaciones/);
  assert.match(html, /Dejar de recibirlo/);
});

test('unsubscribe token: ida y vuelta, y no acepta una firma tocada', () => {
  process.env.INTERNAL_API_KEY ??= 'test-secret';
  const t = signUnsubscribeToken('00000000-0000-0000-0000-000000000001', 'weekly_report');
  assert.deepEqual(verifyUnsubscribeToken(t), {
    uid: '00000000-0000-0000-0000-000000000001',
    k: 'weekly_report',
  });
  const [payload] = t.split('.');
  assert.equal(verifyUnsubscribeToken(`${payload}.AAAA`), null);
  assert.equal(verifyUnsubscribeToken('basura'), null);
});

test('casos: sin casos habilitados ni casos en la semana no aparecen', () => {
  const m = emptyMetrics();
  m.totals.conversations = 5;
  m.buddies = [
    {
      workflow_id: 1, name: 'B', conversations: 5, new_contacts: 1, buddy_replies: 5, escalations: 0,
      cases_opened: 0, cases_completed: 0, cases_by_type: [], ml_questions_answered: 0,
    },
  ];
  const render = () =>
    renderWeeklyReport({
      company: 'X', weekStart: '2026-11-23', current: m, previous: null,
      includedUsesPerInbox: 1750, unsubscribeUrl: null,
    }).html;

  assert.equal(showCases(m), false);
  assert.doesNotMatch(render(), /Casos abiertos|>Casos</);
  assert.match(render(), /width="50%"/);

  m.cases_enabled = true;
  assert.equal(showCases(m), true);
  assert.match(render(), /Casos abiertos/);

  // Apagados, pero hubo casos en la semana: se muestran igual.
  m.cases_enabled = false;
  m.totals.cases_opened = 1;
  assert.equal(showCases(m), true);
});

test('renderWeeklyReport: la barra de usos se pinta por canal con los colores del dashboard', () => {
  const m = emptyMetrics();
  m.totals.conversations = 5;
  m.usage = {
    month_start: '2026-12-01T03:00:00+00:00',
    uses: 1691,
    billable_inboxes: 2,
    by_channel: [
      { channel: 'web', uses: 1496 },
      { channel: 'test', uses: 159 },
      { channel: 'whatsapp', uses: 36 },
    ],
  };
  const { html } = renderWeeklyReport({
    company: 'Delirante',
    weekStart: '2026-12-14',
    current: m,
    previous: emptyMetrics(),
    includedUsesPerInbox: 1750,
    unsubscribeUrl: null,
  });
  assert.match(html, /1\.691 de 3\.500 incluidos/);
  // Orden de apilado fijo: WhatsApp, Web, Pruebas, cada uno con su color.
  const wa = html.indexOf('background-color:#257de0');
  const web = html.indexOf('background-color:#f47230');
  const tst = html.indexOf('background-color:#a3a3a3');
  assert.ok(wa > 0 && web > wa && tst > web, 'segmentos en orden WhatsApp → Web → Pruebas');
  assert.match(html, /Web <strong[^>]*>1\.496<\/strong>/);
  assert.match(html, /también las pruebas en el editor/);
});
