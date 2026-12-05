// Operaciones sobre Google Calendar (API v3) con el cliente OAuth por client_id.
// Scope: calendar.events (lectura/escritura de eventos). Disponibilidad se infiere
// listando eventos del rango (no usamos freebusy para no pedir calendar.readonly).
//
// Turnos (busyEvents, createEvent, updateEvent, deleteEvent) usa la cuenta de Google Calendar
// conectada por COMPOSIO (es la que el cliente conecta hoy desde Integraciones). Si no tiene, cae
// a la conexión propia vieja (google_connections), para quien la conectó antes.
import { google, calendar_v3 } from 'googleapis';
import { googleApiService } from './google-api.service';
import { composioService } from './composio.service';

const API = 'https://www.googleapis.com/calendar/v3';
const TOOLKIT = 'googlecalendar';

export class GoogleCalendarError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'GoogleCalendarError';
  }
}

/**
 * Llama la API de Calendar con la cuenta de Composio. `null` = el cliente no la tiene conectada
 * (se usa la conexión propia). Un error de Google se lanza con su status (sin el body: puede traer
 * la descripción del evento, con datos del paciente).
 */
async function viaComposio(
  clientId: number,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  query?: Record<string, string | number>,
  body?: unknown,
): Promise<{ data: unknown } | null> {
  const res = await composioService.request(clientId, TOOLKIT, { method, endpoint: `${API}${path}`, query, body });
  if (!res.connected) return null;
  if (res.status >= 400) {
    const msg = (res.data as { error?: { message?: string } } | null)?.error?.message;
    throw new GoogleCalendarError(res.status, `Google Calendar respondió ${res.status}${msg ? `: ${msg.slice(0, 120)}` : ''}`);
  }
  return { data: res.data };
}

const calPath = (calendarId: string) => `/calendars/${encodeURIComponent(calendarId)}`;

function eventBody(input: UpdateEventInput): calendar_v3.Schema$Event {
  const b: calendar_v3.Schema$Event = {};
  if (input.summary !== undefined) b.summary = input.summary;
  if (input.description !== undefined) b.description = input.description;
  if (input.location !== undefined) b.location = input.location;
  if (input.start !== undefined) b.start = { dateTime: input.start, timeZone: input.timezone };
  if (input.end !== undefined) b.end = { dateTime: input.end, timeZone: input.timezone };
  if (input.attendees !== undefined) b.attendees = input.attendees.map((email) => ({ email }));
  return b;
}

async function calendarClient(clientId: number) {
  const auth = await googleApiService.authorizedClient(clientId);
  return google.calendar({ version: 'v3', auth });
}

// Normaliza una fecha/hora a RFC3339. Si viene solo fecha (YYYY-MM-DD), la expande
// al inicio o fin del día (UTC). Si ya trae hora, se devuelve tal cual.
function toRfc3339(value: string, edge: 'start' | 'end'): string {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return edge === 'start' ? `${v}T00:00:00Z` : `${v}T23:59:59Z`;
  }
  return v;
}

// Forma compacta de un evento (lo que recibe el agente).
function shapeEvent(e: calendar_v3.Schema$Event): Record<string, unknown> {
  return {
    id: e.id,
    summary: e.summary ?? null,
    description: e.description ?? null,
    location: e.location ?? null,
    start: e.start?.dateTime ?? e.start?.date ?? null,
    end: e.end?.dateTime ?? e.end?.date ?? null,
    attendees: (e.attendees ?? []).map((a) => a.email).filter(Boolean),
    status: e.status ?? null,
    html_link: e.htmlLink ?? null,
  };
}

export type CreateEventInput = {
  summary: string;
  description?: string;
  location?: string;
  start: string; // ISO datetime
  end: string; // ISO datetime
  timezone?: string;
  attendees?: string[];
};

export type UpdateEventInput = {
  summary?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  timezone?: string;
  attendees?: string[];
};

export const googleCalendarService = {
  async listEvents(
    clientId: number,
    calendarId: string,
    timeMin: string,
    timeMax: string,
  ): Promise<Record<string, unknown>[]> {
    const cal = await calendarClient(clientId);
    const res = await cal.events.list({
      calendarId,
      timeMin: toRfc3339(timeMin, 'start'),
      timeMax: toRfc3339(timeMax, 'end'),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 50,
    });
    return (res.data.items ?? []).map(shapeEvent);
  },

  /**
   * Disponibilidad inferida: lista los eventos del rango y devuelve los bloques
   * ocupados + si el rango está libre. Sin scope extra (usa events.list).
   */
  async checkAvailability(
    clientId: number,
    calendarId: string,
    timeMin: string,
    timeMax: string,
  ): Promise<{ free: boolean; busy: { start: string | null; end: string | null; summary: string | null }[] }> {
    const cal = await calendarClient(clientId);
    const res = await cal.events.list({
      calendarId,
      timeMin: toRfc3339(timeMin, 'start'),
      timeMax: toRfc3339(timeMax, 'end'),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 50,
    });
    const busy = (res.data.items ?? [])
      // ignorar eventos en los que el cliente marcó "libre" (transparency)
      .filter((e) => e.transparency !== 'transparent' && e.status !== 'cancelled')
      .map((e) => ({
        start: e.start?.dateTime ?? e.start?.date ?? null,
        end: e.end?.dateTime ?? e.end?.date ?? null,
        summary: e.summary ?? null,
      }));
    return { free: busy.length === 0, busy };
  },

  async createEvent(
    clientId: number,
    calendarId: string,
    input: CreateEventInput,
  ): Promise<Record<string, unknown>> {
    const viaC = await viaComposio(clientId, 'POST', `${calPath(calendarId)}/events`, undefined, eventBody({ ...input, attendees: input.attendees ?? [] }));
    if (viaC) return shapeEvent(viaC.data as calendar_v3.Schema$Event);
    const cal = await calendarClient(clientId);
    const res = await cal.events.insert({
      calendarId,
      requestBody: {
        summary: input.summary,
        description: input.description,
        location: input.location,
        start: { dateTime: input.start, timeZone: input.timezone },
        end: { dateTime: input.end, timeZone: input.timezone },
        attendees: (input.attendees ?? []).map((email) => ({ email })),
      },
    });
    return shapeEvent(res.data);
  },

  async updateEvent(
    clientId: number,
    calendarId: string,
    eventId: string,
    input: UpdateEventInput,
  ): Promise<Record<string, unknown>> {
    const requestBody = eventBody(input);
    const viaC = await viaComposio(clientId, 'PATCH', `${calPath(calendarId)}/events/${encodeURIComponent(eventId)}`, undefined, requestBody);
    if (viaC) return shapeEvent(viaC.data as calendar_v3.Schema$Event);
    const cal = await calendarClient(clientId);
    const res = await cal.events.patch({ calendarId, eventId, requestBody });
    return shapeEvent(res.data);
  },

  /**
   * Bloques ocupados entre dos instantes, paginando (una agenda de consultorio pasa los 50
   * eventos en una semana). Los eventos de día completo vienen con `date` y se devuelven tal
   * cual: quien llama los convierte con la zona horaria del consultorio. Se ignoran los
   * cancelados y los marcados como "libre". `excludeEventId` sirve para reprogramar un turno sin
   * que se choque consigo mismo.
   */
  async busyEvents(
    clientId: number,
    calendarId: string,
    timeMin: Date,
    timeMax: Date,
    excludeEventId?: string | null,
  ): Promise<{ id: string | null; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string } }[]> {
    const out: { id: string | null; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string } }[] = [];
    let pageToken: string | undefined;
    let native: calendar_v3.Calendar | null = null;
    for (let page = 0; page < 10; page++) {
      const query: Record<string, string | number> = {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        singleEvents: 'true',
        maxResults: 250,
        ...(pageToken ? { pageToken } : {}),
      };
      let data: calendar_v3.Schema$Events;
      const viaC = native ? null : await viaComposio(clientId, 'GET', `${calPath(calendarId)}/events`, query);
      if (viaC) {
        data = viaC.data as calendar_v3.Schema$Events;
      } else {
        native = native ?? (await calendarClient(clientId));
        data = (await native.events.list({ calendarId, timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString(),
          singleEvents: true, maxResults: 250, pageToken })).data;
      }
      const res = { data };
      for (const e of res.data.items ?? []) {
        if (e.status === 'cancelled' || e.transparency === 'transparent') continue;
        if (excludeEventId && e.id === excludeEventId) continue;
        out.push({
          id: e.id ?? null,
          start: { dateTime: e.start?.dateTime ?? undefined, date: e.start?.date ?? undefined },
          end: { dateTime: e.end?.dateTime ?? undefined, date: e.end?.date ?? undefined },
        });
      }
      pageToken = res.data.nextPageToken ?? undefined;
      if (!pageToken) break;
    }
    return out;
  },

  async deleteEvent(clientId: number, calendarId: string, eventId: string): Promise<void> {
    const viaC = await viaComposio(clientId, 'DELETE', `${calPath(calendarId)}/events/${encodeURIComponent(eventId)}`);
    if (viaC) return;
    const cal = await calendarClient(clientId);
    await cal.events.delete({ calendarId, eventId });
  },
};
