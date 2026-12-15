// Cálculo de horarios libres de la agenda de Turnos. Ver docs/tipos-de-buddy-plan.md (fase 4).
//
// Funciones PURAS (sin I/O): el horario de atención del profesional, menos lo ocupado en su
// Google Calendar, con las reglas de anticipación. appointments.service le pasa los eventos ya
// leídos. Todo se calcula en la zona horaria del consultorio: "10:30" es 10:30 en el consultorio,
// esté donde esté el servidor.
import { WEEKDAYS, type Professional, type Weekday } from '../schemas/appointment-config';

export type Interval = { start: Date; end: Date };

/** Partes de calendario de un instante en una zona horaria. */
export function localParts(instant: Date, tz: string): { date: string; time: string; weekday: Weekday } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const weekday = parts.weekday.toLowerCase().slice(0, 3) as Weekday;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, weekday };
}

/** Minutos que la zona está adelantada respecto de UTC en ese instante (Argentina: -180). */
function offsetMinutes(instant: Date, tz: string): number {
  const { date, time } = localParts(instant, tz);
  const asUtc = Date.parse(`${date}T${time}:00Z`);
  return Math.round((asUtc - Math.floor(instant.getTime() / 60000) * 60000) / 60000);
}

/** "2026-12-15" + "10:30" en la zona del consultorio → instante. */
export function zonedTimeToUtc(date: string, time: string, tz: string): Date {
  const naive = Date.parse(`${date}T${time}:00Z`);
  let guess = new Date(naive - offsetMinutes(new Date(naive), tz) * 60000);
  // Segunda pasada por si el offset cambia justo en el medio (horario de verano).
  guess = new Date(naive - offsetMinutes(guess, tz) * 60000);
  return guess;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Acepta "2026-12-15T10:30" (hora del consultorio) o un ISO con zona. */
export function parseLocalDateTime(value: string, tz: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/.exec(value.trim());
  if (m) return zonedTimeToUtc(m[1], m[2], tz);
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t);
}

/** Para el modelo y el paciente: "lunes 15/12 10:30". */
export function formatLocal(instant: Date, tz: string): string {
  const dia = new Intl.DateTimeFormat('es-AR', { timeZone: tz, weekday: 'long' }).format(instant);
  const { date, time } = localParts(instant, tz);
  const [, mm, dd] = date.split('-');
  return `${dia} ${dd}/${mm} ${time}`;
}

/** Lo que espera el modelo de vuelta al reservar: "2026-12-15T10:30" en hora del consultorio. */
export function toLocalIso(instant: Date, tz: string): string {
  const { date, time } = localParts(instant, tz);
  return `${date}T${time}`;
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const fromMinutes = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/**
 * Inicios de turno libres de un profesional para una prestación, desde `fromDate` durante `days`
 * días. Los turnos arrancan al inicio de cada franja y se suceden cada `durationMinutes`.
 */
export function computeSlots(opts: {
  professional: Pick<Professional, 'schedule'>;
  durationMinutes: number;
  fromDate: string;
  days: number;
  now: Date;
  minNoticeHours: number;
  maxDaysAhead: number;
  tz: string;
  busy: Interval[];
}): Date[] {
  const earliest = opts.now.getTime() + opts.minNoticeHours * 3600_000;
  const today = localParts(opts.now, opts.tz).date;
  const lastDate = addDays(today, opts.maxDaysAhead);
  const out: Date[] = [];

  for (let i = 0; i < opts.days; i++) {
    const date = addDays(opts.fromDate, i);
    if (date < today || date > lastDate) continue;
    const weekday = WEEKDAYS[(new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7];
    for (const iv of opts.professional.schedule[weekday] ?? []) {
      const end = toMinutes(iv.to);
      for (let m = toMinutes(iv.from); m + opts.durationMinutes <= end; m += opts.durationMinutes) {
        const start = zonedTimeToUtc(date, fromMinutes(m), opts.tz);
        const finish = new Date(start.getTime() + opts.durationMinutes * 60_000);
        if (start.getTime() < earliest) continue;
        if (opts.busy.some((b) => b.start < finish && b.end > start)) continue;
        out.push(start);
      }
    }
  }
  return out;
}

/**
 * Como mucho `max` horarios por día, repartidos a lo largo del día. `partialDays`: los días con más
 * horarios que los devueltos, para que el Buddy sepa que la lista de ese día no está completa.
 */
export function capPerDay(slots: Date[], max: number, tz: string): { slots: Date[]; partialDays: string[] } {
  const byDay = new Map<string, Date[]>();
  for (const s of slots) {
    const day = localParts(s, tz).date;
    byDay.set(day, [...(byDay.get(day) ?? []), s]);
  }
  const partialDays: string[] = [];
  const out: Date[] = [];
  for (const [day, list] of byDay) {
    if (list.length <= max) {
      out.push(...list);
      continue;
    }
    partialDays.push(day);
    for (let i = 0; i < max; i++) out.push(list[Math.floor((i * list.length) / max)]);
  }
  return { slots: out, partialDays };
}
