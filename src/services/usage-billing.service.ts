import type { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';

/** Usos incluidos por cada inbox del cliente (cualquier canal, WEB incluida). */
const INCLUDED_USES_PER_INBOX = Number(process.env.USAGE_INCLUDED_PER_INBOX ?? 1750);
/** Precio en ARS por cada uso por encima del allowance. */
const PRICE_PER_USE_ARS = Number(process.env.USAGE_PRICE_PER_USE_ARS ?? 34);

export type UsageBillingSummary = {
  period: string;
  clientsProcessed: number;
  clientsBillable: number;
  totalBillableUses: number;
  totalAmountArs: number;
  clientsSynced: number;
  skippedPaid: number;
  errors: number;
  dryRun: boolean;
};

type ComputedItem = {
  clientId: number;
  includedUses: number;
  totalUses: number;
  billableUses: number;
  amountArs: number;
};

function isDryRun(): boolean {
  return process.env.USAGE_BILLING_DRY_RUN === 'true';
}

/**
 * Cálculo puro del excedente de un cliente. Exportado para poder testearlo sin DB.
 *   allowance     = inboxCount * INCLUDED_USES_PER_INBOX
 *   billableUses  = max(0, totalUses - allowance)
 *   amountArs     = billableUses * PRICE_PER_USE_ARS
 */
export function computeOverage(
  totalUses: number,
  inboxCount: number,
): { includedUses: number; billableUses: number; amountArs: number } {
  const includedUses = Math.max(0, inboxCount) * INCLUDED_USES_PER_INBOX;
  const billableUses = Math.max(0, totalUses - includedUses);
  const amountArs = billableUses * PRICE_PER_USE_ARS;
  return { includedUses, billableUses, amountArs };
}

/**
 * Argentina es UTC-3 todo el año (sin horario de verano). El mes se corta en hora
 * AR, igual que la página de Uso, Facturación y el reporte semanal: antes se cortaba
 * en UTC y lo de las 21 a las 24 h del último día se facturaba en el mes siguiente.
 */
const AR_OFFSET_HOURS = 3;

/** Rango [from, to) de un mes calendario en hora AR. `month` es 1-12. */
export function calendarMonthRangeAR(year: number, month: number): {
  period: string;
  from: Date;
  to: Date;
} {
  const from = new Date(Date.UTC(year, month - 1, 1, AR_OFFSET_HOURS));
  const to = new Date(Date.UTC(year, month, 1, AR_OFFSET_HOURS));
  return { period: `${year}-${String(month).padStart(2, '0')}`, from, to };
}

/**
 * Devuelve el período de facturación (mes calendario, hora AR) inmediatamente
 * anterior a `ref`. En el cron del día 1 esto es "el mes que acaba de cerrar".
 * `period` tiene formato 'YYYY-MM'.
 */
export function previousCalendarMonth(ref: Date = new Date()): {
  period: string;
  from: Date;
  to: Date;
} {
  const ar = new Date(ref.getTime() - AR_OFFSET_HOURS * 60 * 60 * 1000);
  const prev = new Date(Date.UTC(ar.getUTCFullYear(), ar.getUTCMonth() - 1, 1));
  return calendarMonthRangeAR(prev.getUTCFullYear(), prev.getUTCMonth() + 1);
}

/**
 * client_id → inboxes que suman créditos: max(inbox_quota, conectados no
 * suspendidos), ver `client_included_inboxes`. Si la consulta falla se corta el
 * batch: seguir con un mapa vacío dejaba a todos con 0 incluidos y les cobraba
 * cada uso como excedente.
 */
async function getInboxAllowance(log: FastifyBaseLogger): Promise<Map<number, number>> {
  const { data, error } = await supabase.rpc('client_inbox_allowance');
  if (error) {
    log.error({ err: error }, 'client_inbox_allowance rpc error');
    throw new Error('usage-billing: no se pudo calcular los créditos incluidos');
  }
  const map = new Map<number, number>();
  for (const row of (data ?? []) as { client_id: number; inbox_count: number }[]) {
    map.set(row.client_id, Number(row.inbox_count));
  }
  return map;
}

/** client_id → usos en el rango [from, to). */
async function getUsageCounts(
  from: Date,
  to: Date,
  log: FastifyBaseLogger,
): Promise<Map<number, number>> {
  const { data, error } = await supabase.rpc('usage_counts_in_range', {
    p_from: from.toISOString(),
    p_to: to.toISOString(),
  });
  if (error) {
    log.error({ err: error }, 'usage_counts_in_range rpc error');
    throw new Error('usage-billing: no se pudo contar los usos');
  }
  const map = new Map<number, number>();
  for (const row of (data ?? []) as { client_id: number; uses: number }[]) {
    map.set(row.client_id, Number(row.uses));
  }
  return map;
}

/**
 * Clientes a los que el excedente no se les cobra: los que nunca se suscribieron
 * (sin fila en client_billing, p. ej. en trial). Sin esto el item quedaba
 * `pending` para siempre, porque no hay preapproval al que sumarlo. Una
 * suscripción pausada/cancelada SÍ conserva el pending: se suma al monto cuando
 * vuelve a autorizarse. `client.is_free` no entra acá: sólo saca el límite de
 * páginas de documentos, hay clientes `is_free` que pagan su suscripción.
 */
async function getNonBillableClients(clientIds: number[], log: FastifyBaseLogger): Promise<Set<number>> {
  if (clientIds.length === 0) return new Set();
  const { data: billings, error } = await supabase
    .from('client_billing')
    .select('client_id')
    .in('client_id', clientIds);
  if (error) {
    // Ante la duda se factura: un pending de más se puede perdonar a mano, uno
    // marcado free no se recupera.
    log.error({ err: error }, 'usage-billing: no se pudo leer client_billing');
    return new Set();
  }
  const subscribed = new Set((billings ?? []).map((b) => b.client_id as number));
  return new Set(clientIds.filter((id) => !subscribed.has(id)));
}

/**
 * Dispara el recálculo del monto del preapproval en el dashboard (donde vive el
 * SDK de MercadoPago). Best-effort: si falla, el pending queda igual escrito y
 * se recuperará en la próxima corrida / evento.
 */
async function triggerPreapprovalSync(clientId: number, log: FastifyBaseLogger): Promise<boolean> {
  const base = (process.env.DASHBOARD_URL ?? '').replace(/\/$/, '');
  const key = process.env.INTERNAL_API_KEY;
  if (!base || !key) {
    log.warn({ client_id: clientId }, 'triggerPreapprovalSync: falta DASHBOARD_URL/INTERNAL_API_KEY — skip');
    return false;
  }
  try {
    const res = await fetch(`${base}/api/billing/sync-preapproval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': key },
      body: JSON.stringify({ clientId }),
    });
    if (!res.ok) {
      log.error({ client_id: clientId, status: res.status }, 'triggerPreapprovalSync: respuesta no OK');
      return false;
    }
    return true;
  } catch (err) {
    log.error({ err, client_id: clientId }, 'triggerPreapprovalSync: fetch error');
    return false;
  }
}

/**
 * Corre el batch de facturación de excedente para un período (por defecto, el
 * mes calendario anterior). Idempotente: no pisa items ya `paid`.
 */
export async function runUsageBillingBatch(
  log: FastifyBaseLogger,
  opts: { ref?: Date; period?: { period: string; from: Date; to: Date } } = {},
): Promise<UsageBillingSummary> {
  const dryRun = isDryRun();
  const { period, from, to } = opts.period ?? previousCalendarMonth(opts.ref);

  log.info(
    { period, from: from.toISOString(), to: to.toISOString(), dryRun, includedPerInbox: INCLUDED_USES_PER_INBOX, pricePerUse: PRICE_PER_USE_ARS },
    'usage-billing: batch iniciado',
  );

  const [allowanceMap, usageMap] = await Promise.all([
    getInboxAllowance(log),
    getUsageCounts(from, to, log),
  ]);

  // Items ya existentes para este período (para respetar los ya pagados).
  const { data: existing } = await supabase
    .from('usage_billing_items')
    .select('client_id, status')
    .eq('billing_period', period);
  const existingStatus = new Map<number, string>();
  for (const r of (existing ?? []) as { client_id: number; status: string }[]) {
    existingStatus.set(r.client_id, r.status);
  }

  const items: ComputedItem[] = [];
  let skippedPaid = 0;

  // Procesamos todo cliente que tuvo uso en el período (los que no usaron no
  // generan excedente ni fila).
  for (const [clientId, totalUses] of usageMap) {
    if (existingStatus.get(clientId) === 'paid') {
      skippedPaid++;
      continue;
    }
    const inboxCount = allowanceMap.get(clientId) ?? 0;
    const { includedUses, billableUses, amountArs } = computeOverage(totalUses, inboxCount);
    items.push({ clientId, includedUses, totalUses, billableUses, amountArs });
  }

  const nonBillable = await getNonBillableClients(
    items.filter((i) => i.billableUses > 0).map((i) => i.clientId),
    log,
  );
  const billable = items.filter((i) => i.billableUses > 0 && !nonBillable.has(i.clientId));
  const summary: UsageBillingSummary = {
    period,
    clientsProcessed: items.length,
    clientsBillable: billable.length,
    totalBillableUses: billable.reduce((s, i) => s + i.billableUses, 0),
    totalAmountArs: billable.reduce((s, i) => s + i.amountArs, 0),
    clientsSynced: 0,
    skippedPaid,
    errors: 0,
    dryRun,
  };

  if (dryRun) {
    log.info(summary, 'usage-billing: batch terminado (dry-run, sin escribir)');
    return summary;
  }

  // Persistir items (upsert idempotente por client_id+billing_period).
  const nowIso = new Date().toISOString();
  const rows = items.map((i) => ({
    client_id: i.clientId,
    billing_period: period,
    included_uses: i.includedUses,
    total_uses: i.totalUses,
    billable_uses: i.billableUses,
    amount_ars: i.amountArs,
    // Se guardan los números reales igual (sirven para ver cuánto consume un
    // cliente sin suscripción); sólo el status dice si se cobra.
    status: i.billableUses > 0 && !nonBillable.has(i.clientId) ? 'pending' : 'free',
    updated_at: nowIso,
  }));

  if (rows.length > 0) {
    const { error: upsertErr } = await supabase
      .from('usage_billing_items')
      .upsert(rows, { onConflict: 'client_id,billing_period' });
    if (upsertErr) {
      log.error({ err: upsertErr }, 'usage-billing: upsert error');
      summary.errors++;
      return summary;
    }
  }

  // Re-sincronizar el preapproval de cada cliente con excedente.
  const clientsToSync = [...new Set(billable.map((i) => i.clientId))];
  let synced = 0;
  for (const clientId of clientsToSync) {
    const ok = await triggerPreapprovalSync(clientId, log);
    if (ok) synced++;
    else summary.errors++;
  }
  summary.clientsSynced = synced;

  log.info(summary, 'usage-billing: batch terminado');
  return summary;
}

export const usageBillingService = {
  runBatch: runUsageBillingBatch,
  computeOverage,
  previousCalendarMonth,
  calendarMonthRangeAR,
};
