import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { commitSchema, routineRunsService, RunConflictError } from '../services/routine-runs.service';

// Avance de la rutina de un chat. Lo llama agente-tilegra una vez por turno, al terminar de
// ejecutar los pasos. Ver docs/rutinas-plan.md.
export async function routineRunsRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // GET /api/chats/:chatId/routine-run?client_id= → última rutina del chat (en curso o reciente)
  // con sus pasos, para el panel de la bandeja. El client_id lo pone el dashboard desde la sesión
  // y scopea la consulta: un chat de otro cliente devuelve null.
  r.get(
    '/:chatId/routine-run',
    {
      schema: {
        tags: ['routines'],
        summary: 'Última rutina de un chat con sus pasos (panel de la bandeja)',
        security: [{ InternalToken: [] }],
        params: z.object({ chatId: z.string().min(1) }),
        querystring: z.object({ client_id: z.coerce.number().int().positive() }),
      },
    },
    async (request, reply) => {
      try {
        const latest = await routineRunsService.getLatestWithSteps(request.query.client_id, request.params.chatId);
        return reply.send(latest ?? { run: null, steps: [] });
      } catch (err) {
        request.log.error({ err, chatId: request.params.chatId }, 'routine-run: lectura falló');
        return reply.status(500).send({ error: 'No se pudo leer la rutina del chat' });
      }
    },
  );

  // PUT /api/chats/:chatId/routine-run → crea o actualiza el run y registra los pasos.
  r.put(
    '/:chatId/routine-run',
    {
      schema: {
        tags: ['routines'],
        summary: 'Guarda el avance de la rutina de un chat (lo llama el runtime)',
        security: [{ InternalToken: [] }],
        params: z.object({ chatId: z.string().min(1) }),
        body: commitSchema,
        response: {
          200: z.object({ run_id: z.number() }),
          409: z.object({ error: z.string() }),
          500: z.object({ error: z.string() }),
        },
      },
    },
    async (request, reply) => {
      try {
        const run_id = await routineRunsService.commit(request.params.chatId, request.body);
        return reply.send({ run_id });
      } catch (err) {
        if (err instanceof RunConflictError) return reply.status(409).send({ error: err.message });
        request.log.error({ err, chatId: request.params.chatId }, 'routine-run: commit falló');
        return reply.status(500).send({ error: 'No se pudo guardar el avance de la rutina' });
      }
    },
  );
}
