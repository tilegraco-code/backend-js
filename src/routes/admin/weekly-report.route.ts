import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { runWeeklyReportBatch } from '../../services/weekly-report.service';

const bodySchema = z
  .object({
    // Lunes (hora AR) de la semana a reportar. Si se omite, la última semana completa.
    week_start: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'week_start debe tener formato YYYY-MM-DD')
      .optional(),
    client_id: z.number().int().positive().optional(),
    // No manda ni escribe nada. Con client_id devuelve además el HTML del mail.
    dry_run: z.boolean().optional(),
    // Reenvía aunque la semana ya esté marcada como enviada/salteada.
    force: z.boolean().optional(),
  })
  .optional();

export async function adminWeeklyReportRoute(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/weekly-report/run',
    {
      schema: {
        tags: ['admin'],
        summary: 'Correr el reporte semanal a mano (o previsualizarlo)',
        description:
          'Corre `runWeeklyReportBatch`. Con `dry_run` no manda ni escribe nada; con `dry_run` + ' +
          '`client_id` devuelve el mail en `preview.html`. Sin `force`, una semana ya enviada no se repite.',
        security: [{ InternalToken: [] }],
        body: bodySchema,
      },
    },
    async (request, reply) => {
      const b = request.body ?? {};
      try {
        return await runWeeklyReportBatch(request.log, {
          weekStart: b.week_start,
          clientId: b.client_id,
          dryRun: b.dry_run,
          force: b.force,
        });
      } catch (err) {
        return reply.status(400).send({ error: (err as Error).message });
      }
    },
  );
}
