import { FastifyInstance, FastifyReply } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppointmentError, appointmentsService } from '../services/appointments.service';
import { safeErr } from '../lib/safe-error';
import { clientCalendar, MAX_CALENDAR_DAYS } from '../services/appointments-calendar.service';

// Turnos. Lo llaman las tools del Buddy de Turnos en agente-tilegra (app/tools/appointments.py).
// Ver docs/tipos-de-buddy-plan.md (fase 4).

/**
 * Un AppointmentError es algo que el Buddy tiene que poder explicarle al paciente ("ese horario
 * ya no está"): va con su código y mensaje. Cualquier otra cosa es un 500 sin detalle interno.
 */
function handleError(err: unknown, reply: FastifyReply) {
  if (err instanceof AppointmentError) {
    const status = { not_configured: 409, invalid: 400, missing_data: 422, not_found: 404, unavailable: 409, calendar: 502 }[err.code];
    return reply.status(status).send({ error: err.message, code: err.code, detail: err.detail ?? null });
  }
  reply.log.error({ err: safeErr(err) }, 'appointments: error inesperado');
  return reply.status(500).send({ error: 'No se pudo completar la operación del turno', code: 'internal', detail: null });
}

const agentChat = { agent_id: z.number().int().positive(), chat_id: z.string().min(1) };

export async function appointmentsRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // POST /api/appointments/search → horarios libres de una prestación (próximos 7 días).
  r.post(
    '/search',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Horarios libres para una prestación',
        security: [{ InternalToken: [] }],
        body: z.object({
          agent_id: z.number().int().positive(),
          service: z.string().min(1),
          professional: z.string().nullish(),
          from: z.string().nullish(),
        }),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        return await appointmentsService.search({ agentId: b.agent_id, service: b.service, professional: b.professional, from: b.from });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // POST /api/appointments → reserva un turno.
  r.post(
    '/',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Reserva un turno',
        security: [{ InternalToken: [] }],
        body: z.object({
          ...agentChat,
          service: z.string().min(1),
          professional: z.string().min(1),
          start: z.string().min(1),
          patient: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])),
          // Datos que juntó una Rutina y que la agenda no define.
          extra: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
          asked: z.array(z.string()).max(60).optional(),
        }),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        const appointment = await appointmentsService.book(
          { agentId: b.agent_id, chatId: b.chat_id, service: b.service, professional: b.professional, start: b.start, patient: b.patient, extra: b.extra, asked: b.asked },
          request.log,
        );
        return reply.status(201).send({ appointment });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // POST /api/appointments/mine → próximos turnos del paciente (DNI + mismo chat, o código).
  r.post(
    '/mine',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Próximos turnos de un paciente',
        security: [{ InternalToken: [] }],
        body: z.object({ ...agentChat, dni: z.string().nullish(), code: z.string().nullish() }),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        return { appointments: await appointmentsService.mine({ agentId: b.agent_id, chatId: b.chat_id, dni: b.dni, code: b.code }) };
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // POST /api/appointments/records → fichas de quienes reservaron desde este chat (módulo Fichas).
  r.post(
    '/records',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Fichas guardadas del chat',
        security: [{ InternalToken: [] }],
        body: z.object(agentChat),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        return { records: await appointmentsService.records({ agentId: b.agent_id, chatId: b.chat_id }) };
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // POST /api/appointments/reschedule
  r.post(
    '/reschedule',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Reprograma un turno',
        security: [{ InternalToken: [] }],
        body: z.object({ ...agentChat, code: z.string().min(1), start: z.string().min(1) }),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        return { appointment: await appointmentsService.reschedule({ agentId: b.agent_id, chatId: b.chat_id, code: b.code, start: b.start }, request.log) };
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // POST /api/appointments/cancel
  r.post(
    '/cancel',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Cancela un turno',
        security: [{ InternalToken: [] }],
        // Sin chat_id: también cancela el negocio desde la página Calendario del dashboard.
        body: z.object({ agent_id: agentChat.agent_id, chat_id: z.string().nullish(), code: z.string().min(1), reason: z.string().nullish() }),
      },
    },
    async (request, reply) => {
      const b = request.body;
      try {
        return { appointment: await appointmentsService.cancel({ agentId: b.agent_id, code: b.code, reason: b.reason }, request.log) };
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // GET /api/appointments/calendar → turnos y ocupados de todos los Buddies de Turnos de la cuenta
  // (página Calendario del dashboard). Ver docs/turnos-modulos-plan.md (fase 2).
  r.get(
    '/calendar',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Calendario de turnos de una cuenta',
        security: [{ InternalToken: [] }],
        querystring: z.object({
          client_id: z.coerce.number().int().positive(),
          from: z.string().datetime({ offset: true }),
          to: z.string().datetime({ offset: true }),
        }),
      },
    },
    async (request, reply) => {
      const q = request.query;
      const from = new Date(q.from);
      const to = new Date(q.to);
      const days = (to.getTime() - from.getTime()) / 86_400_000;
      if (!(days > 0) || days > MAX_CALENDAR_DAYS) {
        return reply.status(400).send({ error: `El rango tiene que ser de 1 a ${MAX_CALENDAR_DAYS} días`, code: 'invalid', detail: null });
      }
      try {
        return await clientCalendar(q.client_id, from, to, request.log);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );
}
