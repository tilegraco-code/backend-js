// Render del mail del reporte semanal. Funciones puras: reciben las métricas que
// devuelve weekly_report_metrics() (ver db/migrations/weekly_reports.sql) y arman
// el asunto y el HTML. Sin LLM: todo lo que dice el mail sale de un conteo.
import { APP_URL, BRAND_GREEN, escapeHtml, layout } from './email.service';
import { channelColor, channelLabel, compareChannels } from '../lib/usage-channels';

export type WeeklyTotals = {
  conversations: number;
  new_contacts: number;
  incoming_messages: number;
  buddy_replies: number;
  escalations: number;
  cases_opened: number;
  cases_completed: number;
};

export type WeeklyBuddy = {
  workflow_id: number;
  name: string;
  conversations: number;
  new_contacts: number;
  buddy_replies: number;
  escalations: number;
  cases_opened: number;
  cases_completed: number;
  cases_by_type: { label: string; count: number }[];
  ml_questions_answered: number;
};

export type WeeklyChannel = {
  provider: string;
  conversations: number;
  new_contacts: number;
  incoming_messages: number;
  escalations: number;
};

export type WeeklyInbox = {
  name: string | null;
  provider: string | null;
  source: string | null;
  status: string | null;
  account_status: string | null;
  suspended: boolean;
};

export type WeeklyMetrics = {
  totals: WeeklyTotals;
  /** Algún Buddy de la org tiene casos habilitados (agent_case_settings.enabled). */
  cases_enabled: boolean;
  buddies: WeeklyBuddy[];
  channels: WeeklyChannel[];
  ml_questions: { received: number; answered_ai: number; answered_seller: number; needs_human: number };
  comments: { platform: string; received: number; replied: number; needs_human: number }[];
  pending: { human_chats: number; ml_questions: number };
  inboxes: WeeklyInbox[];
  usage: {
    month_start: string;
    uses: number;
    billable_inboxes: number;
    /** Usos del mes por agentuse.channel (suma = uses). Opcional: reportes viejos no lo traen. */
    by_channel?: { channel: string; uses: number }[];
  };
};

export type WeeklyReportInput = {
  company: string;
  /** Lunes de la semana reportada, 'YYYY-MM-DD' (hora AR). */
  weekStart: string;
  current: WeeklyMetrics;
  /** Semana anterior, para las variaciones. null = no se pudo calcular. */
  previous: WeeklyMetrics | null;
  includedUsesPerInbox: number;
  /** Link de baja del destinatario. null = no hay URL pública configurada. */
  unsubscribeUrl: string | null;
};

// ---- semana a reportar ------------------------------------------------------

/** Argentina es UTC-3 todo el año (sin horario de verano). */
const AR_OFFSET_MS = 3 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export type WeekRange = { weekStart: string; from: Date; to: Date };

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Semana a reportar, de lunes 00:00 a lunes 00:00 hora Argentina.
 * Sin `weekStart`: la última semana COMPLETA antes de `now`.
 * Con `weekStart` ('YYYY-MM-DD', tiene que ser lunes): esa semana.
 */
export function weekRange(now: Date = new Date(), weekStart?: string): WeekRange {
  if (weekStart) {
    const [y, m, d] = weekStart.split('-').map(Number);
    const from = new Date(Date.UTC(y, m - 1, d) + AR_OFFSET_MS);
    if (Number.isNaN(from.getTime()) || new Date(Date.UTC(y, m - 1, d)).getUTCDay() !== 1) {
      throw new Error(`week_start debe ser un lunes con formato YYYY-MM-DD (llegó ${weekStart})`);
    }
    return { weekStart, from, to: new Date(from.getTime() + 7 * DAY_MS) };
  }
  // "Reloj de pared" argentino expresado en UTC, para leer día y fecha locales.
  const arNow = new Date(now.getTime() - AR_OFFSET_MS);
  const daysSinceMonday = (arNow.getUTCDay() + 6) % 7;
  const thisMondayAr = Date.UTC(
    arNow.getUTCFullYear(),
    arNow.getUTCMonth(),
    arNow.getUTCDate() - daysSinceMonday,
  );
  const lastMondayAr = new Date(thisMondayAr - 7 * DAY_MS);
  const from = new Date(lastMondayAr.getTime() + AR_OFFSET_MS);
  return { weekStart: isoDate(lastMondayAr), from, to: new Date(from.getTime() + 7 * DAY_MS) };
}

// ---- render -------------------------------------------------------------------

const MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

const PROVIDER_LABEL: Record<string, string> = {
  WHATSAPP: 'WhatsApp',
  INSTAGRAM: 'Instagram',
  MESSENGER: 'Messenger',
  TIKTOK: 'TikTok',
  MERCADOLIBRE: 'MercadoLibre (mensajes)',
  WEB: 'Chat web',
};

const COMMENT_PLATFORM_LABEL: Record<string, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  tiktok: 'TikTok',
};

const nf = new Intl.NumberFormat('es-AR');
const n = (v: number): string => nf.format(v);

function addDays(isoDate: string, days: number): { y: number; m: number; d: number } {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth(), d: dt.getUTCDate() };
}

/** "24 al 30 de noviembre" · "29 de diciembre al 4 de enero". */
export function formatWeekLabel(weekStart: string): string {
  const a = addDays(weekStart, 0);
  const b = addDays(weekStart, 6);
  if (a.m === b.m) return `${a.d} al ${b.d} de ${MONTHS[b.m]}`;
  return `${a.d} de ${MONTHS[a.m]} al ${b.d} de ${MONTHS[b.m]}`;
}

/** Mes (nombre) del último día de la semana: el de los usos acumulados. */
function usageMonthName(weekStart: string): string {
  return MONTHS[addDays(weekStart, 6).m];
}

/** ¿Pasó algo en la semana? Si no, no se manda el mail. */
export function hasActivity(m: WeeklyMetrics): boolean {
  const t = m.totals;
  return (
    t.conversations + t.buddy_replies + t.escalations + t.cases_opened + t.cases_completed > 0 ||
    m.ml_questions.received > 0 ||
    m.comments.some((c) => c.received > 0)
  );
}

/** Canales con un problema que el cliente tiene que resolver (los suspendidos no: los cortamos nosotros). */
export function brokenInboxes(inboxes: WeeklyInbox[]): WeeklyInbox[] {
  return inboxes.filter(
    (i) =>
      !i.suspended &&
      (i.account_status === 'disconnected' || i.account_status === 'error' || i.status === 'inactive'),
  );
}

/**
 * Variación contra la semana anterior. Sin base (anterior = 0) no se muestra
 * porcentaje: "de 0 a 5" no es un +∞% útil.
 * `goodWhenUp`: true/false pinta verde o rojo; null = neutro (el volumen de
 * conversaciones no depende del Buddy, que baje no es "malo").
 */
export function formatDelta(
  cur: number,
  prev: number | undefined,
  goodWhenUp: boolean | null = null,
): { text: string; color: string } | null {
  if (prev === undefined || prev === 0) return null;
  if (cur === prev) return { text: 'igual que la semana anterior', color: '#999999' };
  const pct = Math.round(((cur - prev) / prev) * 100);
  const up = cur > prev;
  const arrow = up ? '▲' : '▼';
  const shown = pct === 0 ? '<1' : String(Math.abs(pct));
  const color = goodWhenUp === null ? '#888888' : up === goodWhenUp ? BRAND_GREEN : '#c0392b';
  return { text: `${arrow} ${shown}% vs. semana anterior`, color };
}

function plural(v: number, one: string, many: string): string {
  return `${n(v)} ${v === 1 ? one : many}`;
}

// ---- piezas de HTML ---------------------------------------------------------

const P = (html: string): string =>
  `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#555555;">${html}</p>`;

const H3 = (text: string): string =>
  `<h3 style="margin:32px 0 12px;font-size:16px;font-weight:700;color:#111111;">${text}</h3>`;

const SMALL = (html: string): string =>
  `<p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:#888888;">${html}</p>`;

function kpiCell(
  label: string,
  value: number,
  prev: number | undefined,
  goodWhenUp: boolean | null = null,
): string {
  const delta = formatDelta(value, prev, goodWhenUp);
  return `<td width="33%" valign="top" style="padding:12px 8px;">
  <div style="font-size:26px;font-weight:700;color:#111111;line-height:1.1;">${n(value)}</div>
  <div style="font-size:13px;color:#555555;margin-top:4px;">${label}</div>
  ${delta ? `<div style="font-size:11px;color:${delta.color};margin-top:4px;">${delta.text}</div>` : ''}
</td>`;
}

/**
 * Los casos se muestran si la org los tiene habilitados, o si igual hubo casos en la
 * semana (p.ej. los apagaron a mitad de semana). La mayoría no los usa.
 */
export function showCases(m: WeeklyMetrics): boolean {
  return m.cases_enabled === true || m.totals.cases_opened + m.totals.cases_completed > 0;
}

function kpiGrid(cur: WeeklyTotals, prev: WeeklyTotals | undefined, withCases: boolean): string {
  const cells = [
    kpiCell('Conversaciones', cur.conversations, prev?.conversations),
    kpiCell('Contactos nuevos', cur.new_contacts, prev?.new_contacts),
    kpiCell('Respuestas del Buddy', cur.buddy_replies, prev?.buddy_replies),
    kpiCell('Derivadas a humano', cur.escalations, prev?.escalations, false),
    ...(withCases
      ? [
          kpiCell('Casos abiertos', cur.cases_opened, prev?.cases_opened),
          kpiCell('Casos completados', cur.cases_completed, prev?.cases_completed, true),
        ]
      : []),
  ];
  // 6 indicadores → 3×2; 4 → 2×2.
  const perRow = cells.length === 4 ? 2 : 3;
  const width = perRow === 2 ? '50%' : '33%';
  const rows: string[] = [];
  for (let i = 0; i < cells.length; i += perRow) {
    rows.push(`<tr>${cells.slice(i, i + perRow).join('')}</tr>`);
  }
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 0;background-color:#fafafa;border-radius:8px;">
  ${rows.join('\n  ').replace(/width="33%"/g, `width="${width}"`)}
</table>`;
}

const TH = (text: string, align: 'left' | 'right' = 'right'): string =>
  `<th align="${align}" style="padding:8px 6px;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:0.3px;border-bottom:1px solid #ececec;">${text}</th>`;

const TD = (html: string, align: 'left' | 'right' = 'right'): string =>
  `<td align="${align}" valign="top" style="padding:10px 6px;font-size:14px;color:#333333;border-bottom:1px solid #f3f3f3;">${html}</td>`;

function table(headers: string[], rows: string[][]): string {
  return `<table width="100%" cellpadding="0" cellspacing="0">
  <tr>${headers.map((h, i) => TH(h, i === 0 ? 'left' : 'right')).join('')}</tr>
  ${rows.map((r) => `<tr>${r.map((c, i) => TD(c, i === 0 ? 'left' : 'right')).join('')}</tr>`).join('\n')}
</table>`;
}

function buddiesSection(buddies: WeeklyBuddy[], withCases: boolean): string {
  if (buddies.length === 0) return '';
  const rows = buddies.map((b) => {
    const extra: string[] = [];
    if (b.ml_questions_answered > 0) {
      extra.push(`${plural(b.ml_questions_answered, 'pregunta', 'preguntas')} de MercadoLibre respondidas`);
    }
    if (b.cases_by_type.length > 0) {
      extra.push(
        'Casos: ' + b.cases_by_type.map((c) => `${escapeHtml(c.label)} ${n(c.count)}`).join(' · '),
      );
    }
    if (b.cases_completed > 0) extra.push(`${plural(b.cases_completed, 'caso completado', 'casos completados')}`);
    const name =
      `<strong>${escapeHtml(b.name)}</strong>` + (extra.length ? SMALL(extra.join('<br/>')) : '');
    const row = [name, n(b.conversations), n(b.buddy_replies), n(b.escalations)];
    return withCases ? [...row, n(b.cases_opened)] : row;
  });
  const headers = ['Buddy', 'Conversaciones', 'Respuestas', 'Derivadas'];
  return H3('Por Buddy') + table(withCases ? [...headers, 'Casos'] : headers, rows);
}

function channelsSection(m: WeeklyMetrics): string {
  const rows = m.channels.map((c) => [
    `<strong>${escapeHtml(PROVIDER_LABEL[c.provider] ?? c.provider)}</strong>`,
    n(c.conversations),
    n(c.new_contacts),
    n(c.incoming_messages),
    n(c.escalations),
  ]);

  const lines: string[] = [];
  const q = m.ml_questions;
  if (q.received > 0) {
    const parts = [
      `${n(q.answered_ai)} respondidas por el Buddy`,
      ...(q.answered_seller > 0 ? [`${n(q.answered_seller)} respondidas por vos`] : []),
      ...(q.needs_human > 0 ? [`${n(q.needs_human)} esperan tu respuesta`] : []),
    ];
    lines.push(
      `<strong>Preguntas en MercadoLibre:</strong> ${plural(q.received, 'recibida', 'recibidas')} · ${parts.join(' · ')}`,
    );
  }
  for (const c of m.comments) {
    if (c.received === 0) continue;
    const label = COMMENT_PLATFORM_LABEL[c.platform] ?? escapeHtml(c.platform);
    lines.push(
      `<strong>Comentarios en ${label}:</strong> ${plural(c.received, 'recibido', 'recibidos')} · ${n(c.replied)} respondidos` +
        (c.needs_human > 0 ? ` · ${n(c.needs_human)} para revisar` : ''),
    );
  }

  if (rows.length === 0 && lines.length === 0) return '';
  return (
    H3('Por canal') +
    (rows.length
      ? table(['Canal', 'Conversaciones', 'Contactos nuevos', 'Mensajes recibidos', 'Derivadas'], rows)
      : '') +
    (lines.length
      ? `<div style="margin-top:12px;">${lines.map((l) => P(l)).join('')}</div>`
      : '')
  );
}

function alertsSection(m: WeeklyMetrics, includedPerInbox: number): string {
  const items: string[] = [];
  if (m.pending.human_chats > 0) {
    items.push(
      `<a href="${APP_URL}/dashboard/inbox" style="color:#111111;"><strong>${plural(m.pending.human_chats, 'conversación espera', 'conversaciones esperan')}</strong></a> la respuesta de una persona de tu equipo.`,
    );
  }
  if (m.pending.ml_questions > 0) {
    items.push(
      `<a href="${APP_URL}/dashboard/inbox?tab=mercadolibre&status=needs_human" style="color:#111111;"><strong>${plural(m.pending.ml_questions, 'pregunta', 'preguntas')} de MercadoLibre</strong></a> sin responder.`,
    );
  }
  for (const i of brokenInboxes(m.inboxes)) {
    const label = PROVIDER_LABEL[i.provider ?? ''] ?? i.provider ?? 'Canal';
    const name = i.name ? ` "${escapeHtml(i.name)}"` : '';
    items.push(`El canal <strong>${escapeHtml(label)}${name}</strong> está desconectado: tu Buddy no recibe sus mensajes.`);
  }
  const included = m.usage.billable_inboxes * includedPerInbox;
  if (included > 0 && m.usage.uses > included) {
    items.push(
      `Superaste los usos incluidos del mes (${n(m.usage.uses)} de ${n(included)}). El excedente se cobra con tu próxima factura.`,
    );
  }
  if (items.length === 0) return '';
  return `<div style="margin:0 0 24px;padding:14px 16px;background-color:#fff8e6;border:1px solid #f5e1a4;border-radius:8px;">
  <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#8a6d00;text-transform:uppercase;letter-spacing:0.3px;">Para revisar · al cierre de la semana</p>
  ${items.map((t) => `<p style="margin:0 0 6px;font-size:14px;line-height:1.5;color:#333333;">• ${t}</p>`).join('')}
</div>`;
}

function usageSection(m: WeeklyMetrics, weekStart: string, includedPerInbox: number): string {
  const included = m.usage.billable_inboxes * includedPerInbox;
  if (included === 0) return '';
  const pct = Math.round((m.usage.uses / included) * 100);
  const bar = Math.min(100, pct);
  const over = m.usage.uses > included;

  // Un segmento por canal, con el mismo color que en los gráficos del dashboard.
  // Si se pasó del incluido la barra se llena y los segmentos se reparten el total.
  const channels = (m.usage.by_channel ?? [])
    .filter((c) => c.uses > 0)
    .sort((a, b) => compareChannels(a.channel, b.channel));
  const scale = over ? m.usage.uses : included;
  const cell = (width: number, color: string) =>
    `<td width="${width.toFixed(2)}%" style="background-color:${color};height:8px;font-size:0;line-height:0;">&nbsp;</td>`;
  const segments = channels.length
    ? channels.map((c) => cell((c.uses / scale) * 100, channelColor(c.channel))).join('')
    : cell(bar, over ? '#c0392b' : BRAND_GREEN);
  const rest = bar < 100 ? `<td style="font-size:0;line-height:0;">&nbsp;</td>` : '';

  const legend = channels.length
    ? `<p style="margin:8px 0 0;font-size:12px;line-height:1.8;color:#555555;">${channels
        .map(
          (c) =>
            `<span style="white-space:nowrap;margin-right:12px;"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;background-color:${channelColor(c.channel)};margin-right:4px;"></span>${escapeHtml(channelLabel(c.channel))} <strong style="color:#111111;">${n(c.uses)}</strong></span>`,
        )
        .join('')}</p>`
    : '';

  return (
    H3(`Usos de ${usageMonthName(weekStart)}`) +
    P(`${n(m.usage.uses)} de ${n(included)} incluidos en tu plan (${n(pct)}%).`) +
    `<table width="100%" cellpadding="0" cellspacing="0" style="background-color:#eeeeee;border-radius:4px;height:8px;overflow:hidden;"><tr>
  ${segments}
  ${rest}
</tr></table>` +
    legend +
    (channels.some((c) => c.channel === 'test')
      ? SMALL('Todos los canales consumen créditos, también las pruebas en el editor.')
      : '')
  );
}

export function renderWeeklyReport(input: WeeklyReportInput): { subject: string; html: string } {
  const { current: m, previous } = input;
  const week = formatWeekLabel(input.weekStart);
  const company = escapeHtml(input.company);

  const t = m.totals;
  const share =
    t.conversations > 0 && t.escalations > 0
      ? ` (${Math.round((t.escalations / t.conversations) * 100)}% de las conversaciones)`
      : '';
  const lead = P(
    `Resumen de lo que hicieron los Buddies de <strong>${company}</strong> en la semana del ${week}.` +
      (t.escalations > 0
        ? ` Derivaron ${plural(t.escalations, 'conversación', 'conversaciones')} a tu equipo${share}.`
        : t.conversations > 0
          ? ' No derivaron ninguna conversación a tu equipo.'
          : ''),
  );

  const definitions = SMALL(
    'Conversación: chat con al menos un mensaje recibido en la semana. ' +
      'Respuesta: cada vez que el Buddy contestó. Derivada: conversación que el Buddy pasó a una persona. ' +
      'No se cuentan los chats de prueba.',
  );

  const bodyHtml =
    alertsSection(m, input.includedUsesPerInbox) +
    lead +
    kpiGrid(t, previous?.totals, showCases(m)) +
    buddiesSection(m.buddies, showCases(m)) +
    channelsSection(m) +
    usageSection(m, input.weekStart, input.includedUsesPerInbox) +
    `<div style="margin-top:24px;">${definitions}</div>`;

  const footerHtml =
    `Recibís este resumen porque tenés rol de owner o admin en ${company}.` +
    (input.unsubscribeUrl
      ? ` <a href="${input.unsubscribeUrl}" style="color:#999999;">Dejar de recibirlo</a>.`
      : '');

  return {
    subject: `Tu semana en Tilegra: ${week}`,
    html: layout({
      title: `Resumen semanal · ${week}`,
      bodyHtml,
      cta: { label: 'Ver conversaciones', href: `${APP_URL}/dashboard/inbox` },
      footerHtml,
    }),
  };
}
