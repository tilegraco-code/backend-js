import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { routinesService } from '../services/routines.service';
import { appointmentConfigService } from '../services/appointment-config.service';
import { safeErr } from '../lib/safe-error';

// Agenda de un Buddy de Turnos. La consume el tab "Agenda" del dashboard, que verifica la sesión y
// que el agente sea del cliente antes de llamar acá. Ver docs/tipos-de-buddy-plan.md (fase 4).
export async function appointmentConfigRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const params = z.object({ agentId: z.coerce.number().int().positive() });

  // GET /api/agents/:agentId/appointment-config
  r.get(
    '/:agentId/appointment-config',
    { schema: { tags: ['appointments'], summary: 'Agenda de un Buddy de Turnos', security: [{ InternalToken: [] }], params } },
    async (request, reply) => {
      try {
        return await appointmentConfigService.get(request.params.agentId);
      } catch (err) {
        request.log.error({ err: safeErr(err) }, 'appointment-config: lectura falló');
        return reply.status(500).send({ error: 'No se pudo leer la agenda' });
      }
    },
  );

  // PUT /api/agents/:agentId/appointment-config → guarda la agenda entera. 422 con `issues`.
  r.put(
    '/:agentId/appointment-config',
    {
      schema: {
        tags: ['appointments'],
        summary: 'Guarda la agenda de un Buddy de Turnos',
        security: [{ InternalToken: [] }],
        params,
        body: z.unknown(),
      },
    },
    async (request, reply) => {
      try {
        const { agentId } = request.params;
        const before = await appointmentConfigService.get(agentId);
        const result = await appointmentConfigService.save(agentId, request.body, request.log);
        if (!result.ok) {
          return reply.status(422).send({ error: result.issues[0]?.message ?? 'Agenda inválida', issues: result.issues });
        }
        // Agenda recién armada: el Buddy arranca con la rutina de turnos ya hecha. Es un extra: si
        // falla, la agenda quedó guardada y la rutina se puede crear desde la tab Rutinas.
        if (!before.config.professionals.length && result.config.professionals.length) {
          await routinesService.createBooking(agentId, request.log, { onlyIfNone: true }).catch((err) => {
            request.log.warn({ err: safeErr(err), agentId }, 'appointment-config: no se pudo crear la rutina de turnos');
          });
        }
        return { ok: true, config: result.config };
      } catch (err) {
        request.log.error({ err: safeErr(err) }, 'appointment-config: guardado falló');
        return reply.status(500).send({ error: 'No se pudo guardar la agenda' });
      }
    },
  );
}
