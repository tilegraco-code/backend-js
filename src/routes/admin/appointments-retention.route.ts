import { FastifyInstance } from 'fastify';
import { runAppointmentsRetention } from '../../services/appointments-retention.service';
import { safeErr } from '../../lib/safe-error';

// POST /api/admin/appointments-retention/run → corre la retención de Turnos ahora (la misma que
// corre el cron diario). Ver src/services/appointments-retention.service.ts.
export async function adminAppointmentsRetentionRoute(app: FastifyInstance): Promise<void> {
  app.post(
    '/appointments-retention/run',
    {
      schema: {
        tags: ['admin'],
        summary: 'Borrar ahora los datos de pacientes de turnos vencidos',
        security: [{ InternalToken: [] }],
      },
    },
    async (request, reply) => {
      try {
        return await runAppointmentsRetention(request.log);
      } catch (err) {
        request.log.error({ err: safeErr(err) }, 'appointments-retention: corrida manual falló');
        return reply.status(500).send({ error: 'No se pudo correr la retención' });
      }
    },
  );
}
