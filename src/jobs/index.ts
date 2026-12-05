import type { FastifyBaseLogger } from 'fastify';
import type { ScheduledTask } from 'node-cron';
import { registerExampleJob } from './example.job';
import { registerUnipileFollowUpJob } from './unipile-follow-up.job';
import { registerAccountLifecycleJob } from './account-lifecycle.job';
import { registerUsageBillingJob } from './usage-billing.job';
import { registerPaymentReconcileJob } from './payment-reconcile.job';
import { registerLearningsJob } from './learnings.job';
import { registerTokenBackfillJob } from './usage-tokens.job';
import { registerMercadolibreQuestionsPollJob } from './mercadolibre-questions-poll.job';
import { registerChatDocumentsProcessJob } from './chat-documents-process.job';
import { registerCasesSyncJob } from './cases-sync.job';
import { registerCaseNotifyJob } from './case-notify.job';
import { registerGameTimeoutJob } from './game-timeout.job';
import { registerWeeklyReportJob } from './weekly-report.job';
import { registerAppointmentsRetentionJob } from './appointments-retention.job';

let tasks: ScheduledTask[] = [];

export function startJobs(log: FastifyBaseLogger): void {
  if (process.env.DISABLE_JOBS === 'true') {
    log.warn('Cron jobs deshabilitados por DISABLE_JOBS=true');
    return;
  }

  tasks = [
    registerExampleJob(log),
    registerUnipileFollowUpJob(log),
    registerAccountLifecycleJob(log),
    registerUsageBillingJob(log),
    registerPaymentReconcileJob(log),
    registerLearningsJob(log),
    registerTokenBackfillJob(log),
    registerMercadolibreQuestionsPollJob(log),
    registerChatDocumentsProcessJob(log),
    registerCasesSyncJob(log),
    registerCaseNotifyJob(log),
    registerGameTimeoutJob(log),
    registerWeeklyReportJob(log),
    registerAppointmentsRetentionJob(log),
  ];
  log.info({ count: tasks.length }, 'Cron jobs iniciados');
}

export function stopJobs(): void {
  for (const task of tasks) {
    task.stop();
  }
  tasks = [];
}
