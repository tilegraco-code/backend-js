// Página "Calendario" del dashboard: los turnos de todos los Buddies de Turnos de una cuenta y lo
// ocupado en sus Google Calendar. Ver docs/turnos-modulos-plan.md (fase 2).
//
// Los turnos del Buddy van con su detalle (prestación, nombre, código). El resto de los eventos de
// Google van como "Ocupado": solo inicio y fin, sin título ni descripción (decisión 2 del plan).
// busyEvents ya no trae más que eso.
import { FastifyBaseLogger } from 'fastify';
import { supabase } from '../lib/supabase';
import { safeErr } from '../lib/safe-error';
import { VOCABULARY } from '../schemas/appointment-config';
import { appointmentConfigService } from './appointment-config.service';
import { googleCalendarService } from './google-calendar.service';
import { zonedTimeToUtc } from './appointment-slots';

export const MAX_CALENDAR_DAYS = 42;

export type CalendarProfessional = {
  agent_id: number;
  agent_name: string;
  key: string;
  label: string;
  calendar_id: string;
};

export type CalendarEvent =
  | {
      type: 'appointment';
      agent_id: number;
      professional_key: string;
      code: string;
      service: string;
      client_name: string;
      start: string;
      end: string;
    }
  | { type: 'busy'; calendar_id: string; start: string; end: string; all_day: boolean };

export type ClientCalendar = {
  timezone: string;
  agents: { agent_id: number; name: string; client_label: string }[];
  professionals: CalendarProfessional[];
  events: CalendarEvent[];
  // Calendarios que no se pudieron leer (Google desconectado, sin permiso): la página lo avisa.
  calendar_errors: string[];
};

export async function clientCalendar(clientId: number, from: Date, to: Date, log: FastifyBaseLogger): Promise<ClientCalendar> {
  const { data: projects, error: pErr } = await supabase.from('project').select('project_id, name').eq('client_id', clientId);
  if (pErr) throw new Error(`calendario: proyectos (${pErr.code})`);
  const names = new Map((projects ?? []).map((p) => [p.project_id as number, (p.name as string) || 'Buddy']));
  if (!names.size) return empty();

  const { data: agents, error: aErr } = await supabase
    .from('agent')
    .select('agent_id, project_id')
    .eq('kind', 'appointments')
    .in('project_id', [...names.keys()]);
  if (aErr) throw new Error(`calendario: agentes (${aErr.code})`);
  if (!agents?.length) return empty();

  const configs = await Promise.all(
    agents.map(async (a) => ({ agent: a, ...(await appointmentConfigService.get(a.agent_id as number)) })),
  );
  const conAgenda = configs.filter((c) => c.has_config);
  if (!conAgenda.length) {
    return { ...empty(), agents: agents.map((a) => ({ agent_id: a.agent_id, name: names.get(a.project_id) ?? 'Buddy', client_label: 'cliente' })) };
  }

  const professionals: CalendarProfessional[] = [];
  for (const c of conAgenda) {
    for (const p of c.config.professionals.filter((x) => x.active)) {
      professionals.push({
        agent_id: c.agent.agent_id,
        agent_name: names.get(c.agent.project_id) ?? 'Buddy',
        key: p.key,
        label: p.label,
        calendar_id: p.calendar_id,
      });
    }
  }

  // 1. Turnos del Buddy.
  const { data: rows, error: rErr } = await supabase
    .from('appointments')
    .select('agent_id, code, professional_key, service_key, start_at, end_at, patient_data, event_id')
    .in('agent_id', conAgenda.map((c) => c.agent.agent_id))
    .eq('client_id', clientId)
    .eq('status', 'booked')
    .lt('start_at', to.toISOString())
    .gt('end_at', from.toISOString())
    .order('start_at')
    .limit(1000);
  if (rErr) throw new Error(`calendario: turnos (${rErr.code})`);

  const events: CalendarEvent[] = [];
  const ownEventIds = new Set<string>();
  for (const r of rows ?? []) {
    const cfg = conAgenda.find((c) => c.agent.agent_id === r.agent_id)!.config;
    if (r.event_id) ownEventIds.add(r.event_id as string);
    events.push({
      type: 'appointment',
      agent_id: r.agent_id as number,
      professional_key: r.professional_key as string,
      code: r.code as string,
      service: cfg.services.find((s) => s.key === r.service_key)?.label ?? (r.service_key as string),
      // Vacío si ya pasó la retención (el turno queda sin datos de la persona).
      client_name: String((r.patient_data as Record<string, unknown> | null)?.nombre ?? ''),
      start: r.start_at as string,
      end: r.end_at as string,
    });
  }

  // 2. Lo demás de cada calendario, como "Ocupado". Un calendario compartido se lee una vez.
  const timezone = conAgenda[0].config.timezone;
  const calendars = [...new Set(professionals.map((p) => p.calendar_id))];
  const calendar_errors: string[] = [];
  await Promise.all(
    calendars.map(async (cal) => {
      try {
        const busy = await googleCalendarService.busyEvents(clientId, cal, from, to);
        for (const e of busy) {
          if (e.id && ownEventIds.has(e.id)) continue;
          const allDay = !e.start.dateTime;
          const start = e.start.dateTime ? new Date(e.start.dateTime) : e.start.date ? zonedTimeToUtc(e.start.date, '00:00', timezone) : null;
          const end = e.end.dateTime ? new Date(e.end.dateTime) : e.end.date ? zonedTimeToUtc(e.end.date, '00:00', timezone) : null;
          if (start && end) events.push({ type: 'busy', calendar_id: cal, start: start.toISOString(), end: end.toISOString(), all_day: allDay });
        }
      } catch (err) {
        log.warn({ err: safeErr(err), clientId }, 'calendario: no se pudo leer un calendario');
        calendar_errors.push(cal);
      }
    }),
  );

  return {
    timezone,
    agents: conAgenda.map((c) => ({
      agent_id: c.agent.agent_id,
      name: names.get(c.agent.project_id) ?? 'Buddy',
      client_label: VOCABULARY[c.config.template].client,
    })),
    professionals,
    events: events.sort((a, b) => a.start.localeCompare(b.start)),
    calendar_errors,
  };
}

function empty(): ClientCalendar {
  return { timezone: 'America/Argentina/Buenos_Aires', agents: [], professionals: [], events: [], calendar_errors: [] };
}
