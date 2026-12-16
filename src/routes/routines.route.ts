import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { routinesService, type SaveResult } from '../services/routines.service';

// Rutinas de un Buddy. Ver docs/rutinas-plan.md. Las consumen el panel Rutinas del dashboard y el
// copiloto; los dos verifican que el Buddy sea del cliente antes de llamar acá.
//
// Errores de validación: 422 con `issues` ([{ path, message, node_id? }]) para marcar cada
// problema en su paso. Al guardar bien puede volver `warnings` (disparadores que se pisan): es un
// aviso, la rutina ya quedó guardada.
export async function routinesRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const agentParams = z.object({ agentId: z.coerce.number().int().positive() });
  const routineParams = agentParams.extend({ routineId: z.coerce.number().int().positive() });

  const send = (reply: { status: (n: number) => { send: (b: unknown) => unknown } }, result: SaveResult) => {
    if (result.ok) return reply.status(200).send({ ok: true, routine: result.routine, warnings: result.warnings });
    if (result.status === 422) {
      return reply.status(422).send({ error: result.issues[0]?.message ?? 'Rutina inválida', issues: result.issues });
    }
    return reply.status(result.status).send({ error: result.error });
  };

  // GET /api/agents/:agentId/routines
  r.get(
    '/:agentId/routines',
    {
      schema: {
        tags: ['routines'],
        summary: 'Rutinas de un Buddy',
        security: [{ InternalToken: [] }],
        params: agentParams,
      },
    },
    async (request, reply) => {
      try {
        return reply.send({ routines: await routinesService.list(request.params.agentId) });
      } catch (err) {
        request.log.error({ err }, 'routines: lectura falló');
        return reply.status(500).send({ error: 'No se pudieron leer las rutinas' });
      }
    },
  );

  // POST /api/agents/:agentId/routines → crea una rutina.
  r.post(
    '/:agentId/routines',
    {
      schema: {
        tags: ['routines'],
        summary: 'Crea una rutina',
        security: [{ InternalToken: [] }],
        params: agentParams,
        body: z.unknown(),
      },
    },
    async (request, reply) => {
      try {
        return send(reply, await routinesService.create(request.params.agentId, request.body, request.log));
      } catch (err) {
        request.log.error({ err }, 'routines: alta falló');
        return reply.status(500).send({ error: 'No se pudo guardar la rutina' });
      }
    },
  );

  // POST /api/agents/:agentId/routines/booking-template → crea la rutina pre-armada de Turnos.
  r.post(
    '/:agentId/routines/booking-template',
    {
      schema: {
        tags: ['routines'],
        summary: 'Crea la rutina pre-armada para sacar turnos',
        security: [{ InternalToken: [] }],
        params: agentParams,
      },
    },
    async (request, reply) => {
      try {
        return send(reply, await routinesService.createBooking(request.params.agentId, request.log));
      } catch (err) {
        request.log.error({ err }, 'routines: alta de la pre-armada falló');
        return reply.status(500).send({ error: 'No se pudo crear la rutina' });
      }
    },
  );

  // PATCH /api/agents/:agentId/routines/:routineId → edita cualquier subconjunto de campos
  // (prender/apagar, renombrar, cambiar el disparador o el árbol entero).
  r.patch(
    '/:agentId/routines/:routineId',
    {
      schema: {
        tags: ['routines'],
        summary: 'Edita una rutina',
        security: [{ InternalToken: [] }],
        params: routineParams,
        body: z.unknown(),
      },
    },
    async (request, reply) => {
      try {
        const { agentId, routineId } = request.params;
        return send(reply, await routinesService.update(agentId, routineId, request.body, request.log));
      } catch (err) {
        request.log.error({ err }, 'routines: edición falló');
        return reply.status(500).send({ error: 'No se pudo guardar la rutina' });
      }
    },
  );

  // DELETE /api/agents/:agentId/routines/:routineId
  r.delete(
    '/:agentId/routines/:routineId',
    {
      schema: {
        tags: ['routines'],
        summary: 'Borra una rutina',
        security: [{ InternalToken: [] }],
        params: routineParams,
      },
    },
    async (request, reply) => {
      try {
        const { agentId, routineId } = request.params;
        const deleted = await routinesService.remove(agentId, routineId, request.log);
        if (!deleted) return reply.status(404).send({ error: 'Rutina no encontrada' });
        return reply.send({ ok: true });
      } catch (err) {
        request.log.error({ err }, 'routines: baja falló');
        return reply.status(500).send({ error: 'No se pudo borrar la rutina' });
      }
    },
  );
}
