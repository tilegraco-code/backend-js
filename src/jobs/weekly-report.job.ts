import cron, { ScheduledTask } from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { runWeeklyReportBatch } from '../services/weekly-report.service';

// Lunes 12:00 UTC = 9:00 Argentina. Reporta la semana lunes–domingo que acaba de cerrar.
const DEFAULT_SCHEDULE = '0 12 * * 1';

export function registerWeeklyReportJob(log: FastifyBaseLogger): ScheduledTask {
  const schedule = process.env.WEEKLY_REPORT_CRON ?? DEFAULT_SCHEDULE;
  // Opt-in: hasta poner WEEKLY_REPORT_ENABLED=true el cron no manda nada (se puede probar
  // antes con POST /api/admin/weekly-report/run).
  const enabled = process.env.WEEKLY_REPORT_ENABLED === 'true';
  let running = false;

  const task = cron.schedule(
    schedule,
    async () => {
      const jobLog = log.child({ job: 'weekly-report' });
      if (!enabled) {
        jobLog.info('weekly-report deshabilitado (WEEKLY_REPORT_ENABLED != true)');
        return;
      }
      if (running) return;
      running = true;
      try {
        await runWeeklyReportBatch(jobLog);
      } catch (err) {
        jobLog.error({ err }, 'weekly-report cron error');
      } finally {
        running = false;
      }
    },
    { scheduled: true, timezone: process.env.TZ ?? 'UTC' },
  );

  log.info({ job: 'weekly-report', schedule, enabled }, 'weekly-report.job registrado');
  return task;
}
