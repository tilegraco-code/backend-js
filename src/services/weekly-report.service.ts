// Reporte semanal por email a los owner/admin de cada org.
// Ver docs/reporte-semanal-plan.md.
//
// Las métricas las calcula weekly_report_metrics() en Postgres (determinista, sin LLM);
// acá se decide a quién mandarle, se arma el mail y se deja registro en weekly_reports.
//
// Candado: weekly_reports tiene unique (client_id, week_start). Antes de mandar se inserta
// la fila en 'sending'; si ya existe, el cliente se saltea (salvo que haya quedado 'failed',
// que se reintenta). Una fila que quedó en 'sending' por un crash NO se reintenta sola:
// preferimos no mandar a mandar dos veces. Se puede forzar desde la ruta admin.
import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { signUnsubscribeToken } from '../lib/unsubscribe-token';
import { emailService } from './email.service';
import {
  DAY_MS,
  hasActivity,
  renderWeeklyReport,
  weekRange,
  type WeeklyMetrics,
} from './weekly-report.email';

const INCLUDED_USES_PER_INBOX = Number(process.env.USAGE_INCLUDED_PER_INBOX ?? 1750);
/** Resend acepta 2 requests/s por defecto. */
const SEND_GAP_MS = 600;

export const WEEKLY_REPORT_KIND = 'weekly_report';

async function getMetrics(clientId: number, from: Date, to: Date): Promise<WeeklyMetrics> {
  const { data, error } = await supabase.rpc('weekly_report_metrics', {
    p_client_id: clientId,
    p_from: from.toISOString(),
    p_to: to.toISOString(),
  });
  if (error) throw new Error(`weekly_report_metrics: ${error.message}`);
  return data as WeeklyMetrics;
}

type Recipient = { userId: string; email: string };

/** Owners y admins del cliente que no se dieron de baja. Los `member` no reciben el reporte. */
async function getRecipients(clientId: number, log: FastifyBaseLogger): Promise<Recipient[]> {
  const { data, error } = await supabase
    .from('user')
    .select('user_id')
    .eq('client_id', clientId)
    .in('role', ['owner', 'admin'])
    .eq('weekly_report_opt_out', false);
  if (error) throw new Error(`user: ${error.message}`);

  const out: Recipient[] = [];
  const seen = new Set<string>();
  for (const row of data ?? []) {
    const userId = row.user_id as string | null;
    if (!userId) continue;
    const { data: auth, error: authError } = await supabase.auth.admin.getUserById(userId);
    const email = auth?.user?.email?.trim().toLowerCase();
    if (authError || !email) {
      log.warn({ client_id: clientId, user_id: userId, err: authError }, 'weekly-report: usuario sin email');
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ userId, email });
  }
  return out;
}

async function getCompany(clientId: number): Promise<string> {
  const { data } = await supabase.from('client').select('company').eq('client_id', clientId).maybeSingle();
  const company = (data?.company as string | null)?.trim();
  return company || 'tu empresa';
}

/**
 * Todos los clientes. El filtro real es `hasActivity`: a una cuenta cortada (trial o
 * impago) no le entran mensajes, así que se saltea sola. No se filtra por inboxes
 * porque MercadoLibre no vive en unipile_inboxes, ni por trial_disconnected_at porque
 * no se limpia cuando el cliente después se suscribe.
 */
async function getClientIds(onlyClientId?: number): Promise<number[]> {
  let q = supabase.from('client').select('client_id');
  if (onlyClientId !== undefined) q = q.eq('client_id', onlyClientId);
  const { data, error } = await q;
  if (error) throw new Error(`client: ${error.message}`);
  return (data ?? []).map((r) => r.client_id as number).sort((a, b) => a - b);
}

function unsubscribeUrl(userId: string): string | null {
  const base = process.env.PUBLIC_URL?.replace(/\/$/, '');
  if (!base) return null;
  return `${base}/api/weekly-report/unsubscribe?t=${encodeURIComponent(
    signUnsubscribeToken(userId, WEEKLY_REPORT_KIND),
  )}`;
}

/** true = este proceso se quedó con el envío de (cliente, semana). */
async function claim(clientId: number, weekStart: string, force: boolean): Promise<boolean> {
  const { error } = await supabase
    .from('weekly_reports')
    .insert({ client_id: clientId, week_start: weekStart, status: 'sending' });
  if (!error) return true;
  if (error.code !== '23505') throw new Error(`weekly_reports insert: ${error.message}`);

  let q = supabase
    .from('weekly_reports')
    .update({ status: 'sending', error: null, skip_reason: null, updated_at: new Date().toISOString() })
    .eq('client_id', clientId)
    .eq('week_start', weekStart);
  if (!force) q = q.eq('status', 'failed');
  const { data, error: updError } = await q.select('id');
  if (updError) throw new Error(`weekly_reports reclaim: ${updError.message}`);
  return (data?.length ?? 0) > 0;
}

async function finish(
  clientId: number,
  weekStart: string,
  patch: {
    status: 'sent' | 'failed' | 'skipped';
    skip_reason?: string;
    recipients?: string[];
    metrics?: WeeklyMetrics;
    error?: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await supabase
    .from('weekly_reports')
    .update({ ...patch, updated_at: now, ...(patch.status === 'sent' ? { sent_at: now } : {}) })
    .eq('client_id', clientId)
    .eq('week_start', weekStart);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type ClientOutcome =
  | 'sent'
  | 'failed'
  | 'already_done'
  | 'skipped_no_activity'
  | 'skipped_no_recipients'
  | 'would_send';

export type WeeklyReportRunResult = {
  weekStart: string;
  from: string;
  to: string;
  dryRun: boolean;
  clients: { clientId: number; outcome: ClientOutcome; recipients: string[]; error?: string }[];
  /** Solo con dry_run + un client_id: el mail tal cual saldría. */
  preview?: { subject: string; html: string };
};

export async function runWeeklyReportBatch(
  log: FastifyBaseLogger,
  opts: { weekStart?: string; clientId?: number; dryRun?: boolean; force?: boolean; now?: Date } = {},
): Promise<WeeklyReportRunResult> {
  const range = weekRange(opts.now ?? new Date(), opts.weekStart);
  const dryRun = opts.dryRun === true;
  const result: WeeklyReportRunResult = {
    weekStart: range.weekStart,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    dryRun,
    clients: [],
  };

  const clientIds = await getClientIds(opts.clientId);
  log.info({ ...result, clients: clientIds.length }, 'weekly-report: inicio');

  for (const clientId of clientIds) {
    const clientLog = log.child({ client_id: clientId });
    let claimed = false;
    try {
      if (!dryRun) {
        claimed = await claim(clientId, range.weekStart, opts.force === true);
        if (!claimed) {
          result.clients.push({ clientId, outcome: 'already_done', recipients: [] });
          continue;
        }
      }

      const current = await getMetrics(clientId, range.from, range.to);
      if (!hasActivity(current)) {
        if (!dryRun) await finish(clientId, range.weekStart, { status: 'skipped', skip_reason: 'no_activity', metrics: current });
        result.clients.push({ clientId, outcome: 'skipped_no_activity', recipients: [] });
        continue;
      }

      const recipients = await getRecipients(clientId, clientLog);
      if (recipients.length === 0) {
        if (!dryRun) await finish(clientId, range.weekStart, { status: 'skipped', skip_reason: 'no_recipients', metrics: current });
        result.clients.push({ clientId, outcome: 'skipped_no_recipients', recipients: [] });
        continue;
      }

      // La semana anterior solo alimenta las variaciones: si falla, el mail sale sin ellas.
      const previous = await getMetrics(
        clientId,
        new Date(range.from.getTime() - 7 * DAY_MS),
        range.from,
      ).catch((err) => {
        clientLog.warn({ err }, 'weekly-report: no se pudo calcular la semana anterior');
        return null;
      });
      const company = await getCompany(clientId);

      const render = (r: Recipient) =>
        renderWeeklyReport({
          company,
          weekStart: range.weekStart,
          current,
          previous,
          includedUsesPerInbox: INCLUDED_USES_PER_INBOX,
          unsubscribeUrl: unsubscribeUrl(r.userId),
        });

      if (dryRun) {
        result.clients.push({ clientId, outcome: 'would_send', recipients: recipients.map((r) => r.email) });
        if (opts.clientId !== undefined) result.preview = render(recipients[0]);
        continue;
      }

      const delivered: string[] = [];
      for (const r of recipients) {
        const { subject, html } = render(r);
        const unsub = unsubscribeUrl(r.userId);
        const ok = await emailService.send(
          r.email,
          subject,
          html,
          clientLog,
          unsub
            ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
            : undefined,
        );
        if (ok) delivered.push(r.email);
        await sleep(SEND_GAP_MS);
      }

      if (delivered.length > 0) {
        await finish(clientId, range.weekStart, { status: 'sent', recipients: delivered, metrics: current });
        result.clients.push({ clientId, outcome: 'sent', recipients: delivered });
      } else {
        await finish(clientId, range.weekStart, { status: 'failed', metrics: current, error: 'ningún envío salió' });
        result.clients.push({ clientId, outcome: 'failed', recipients: [], error: 'ningún envío salió' });
      }
    } catch (err) {
      const message = (err as Error).message;
      clientLog.error({ err }, 'weekly-report: error con el cliente');
      if (claimed) await finish(clientId, range.weekStart, { status: 'failed', error: message }).catch(() => undefined);
      result.clients.push({ clientId, outcome: 'failed', recipients: [], error: message });
    }
  }

  const count = (o: ClientOutcome) => result.clients.filter((c) => c.outcome === o).length;
  log.info(
    {
      weekStart: range.weekStart,
      dryRun,
      sent: count('sent'),
      wouldSend: count('would_send'),
      noActivity: count('skipped_no_activity'),
      noRecipients: count('skipped_no_recipients'),
      alreadyDone: count('already_done'),
      failed: count('failed'),
    },
    'weekly-report: fin',
  );
  return result;
}

/** Baja desde el link del mail. Devuelve false si el usuario no existe. */
export async function optOutWeeklyReport(userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('user')
    .update({ weekly_report_opt_out: true, updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .select('user_id');
  if (error) throw new Error(`user opt-out: ${error.message}`);
  return (data?.length ?? 0) > 0;
}
