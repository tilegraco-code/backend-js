import cron, { ScheduledTask } from 'node-cron';
import type { FastifyBaseLogger } from 'fastify';
import { runAppointmentsRetention } from '../services/appointments-retention.service';
import { safeErr } from '../lib/safe-error';

// Todos los días 07:00 UTC = 04:00 Argentina. Borra los datos de pacientes de turnos vencidos
// (ver appointments-retention.service). Prendido por defecto: es una obligación, no una opción.
// APPOINTMENTS_RETENTION_ENABLED=false lo apaga (por ejemplo, para investigar algo).
const DEFAULT_SCHEDULE = '0 7 * * *';

export function registerAppointmentsRetentionJob(log: FastifyBaseLogger): ScheduledTask {
  const schedule = process.env.APPOINTMENTS_RETENTION_CRON ?? DEFAULT_SCHEDULE;
  const enabled = process.env.APPOINTMENTS_RETENTION_ENABLED !== 'false';
  let running = false;

  const task = cron.schedule(
    schedule,
    async () => {
      const jobLog = log.child({ job: 'appointments-retention' });
      if (!enabled || running) return;
      running = true;
      try {
        await runAppointmentsRetention(jobLog);
      } catch (err) {
        jobLog.error({ err: safeErr(err) }, 'appointments-retention cron error');
      } finally {
        running = false;
      }
    },
    { scheduled: true, timezone: process.env.TZ ?? 'UTC' },
  );

  log.info({ job: 'appointments-retention', schedule, enabled }, 'appointments-retention.job registrado');
  return task;
}
