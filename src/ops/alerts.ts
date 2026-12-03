/**
 * MACROFASE 06 (H.4): alertas operativas calculadas a partir de las métricas (sin servicios externos).
 * Puro: recibe el estado y devuelve qué está mal. Lo consulta la administración protegida y, si se configura,
 * se escribe en el registro como evento `ops.alert` para que cualquier recolector de logs pueda avisar.
 */
import type { MetricsSnapshot } from './metrics.js';
import { stuckJobs, type JobState } from './jobs.js';

export type OpsAlert = { code: string; severity: 'warning' | 'critical'; message: string };

export type AlertInputs = {
  metrics: MetricsSnapshot;
  jobs: JobState[];
  dbConnected: boolean;
  now: number;
  ai?: { globalExhausted?: boolean; uncertainReservations?: number; providerErrorRate?: number };
  push?: { failedLastHour?: number; sentLastHour?: number };
  indexes?: { missing?: number };
};

export const THRESHOLDS = { errorRate: 0.05, minRequests: 50, memoryMb: 900, rateLimitedPerWindow: 200, uncertain: 1, providerErrorRate: 0.3, pushFailureRate: 0.5 };

export function evaluateAlerts(input: AlertInputs, t = THRESHOLDS): OpsAlert[] {
  const alerts: OpsAlert[] = [];
  const { metrics } = input;
  if (!input.dbConnected) alerts.push({ code: 'db_down', severity: 'critical', message: 'MongoDB no está conectada.' });
  if (metrics.requests >= t.minRequests && metrics.serverErrors / metrics.requests > t.errorRate) {
    alerts.push({ code: 'error_rate', severity: 'critical', message: `Errores de servidor por encima del ${Math.round(t.errorRate * 100)} %.` });
  }
  if (metrics.memory.rssMb > t.memoryMb) alerts.push({ code: 'memory', severity: 'warning', message: `Memoria del proceso alta (${metrics.memory.rssMb} MB).` });
  const limited = metrics.counters.rate_limited || 0;
  if (limited > t.rateLimitedPerWindow) alerts.push({ code: 'abuse', severity: 'warning', message: `Muchas peticiones rechazadas por límite (${limited}).` });
  for (const name of stuckJobs(input.jobs, input.now)) alerts.push({ code: `job_stuck:${name}`, severity: 'critical', message: `El proceso «${name}» está atascado o ha dejado de ejecutarse.` });
  for (const job of input.jobs) {
    if (job.lastOk === false && job.failures >= 3) alerts.push({ code: `job_failing:${job.name}`, severity: 'warning', message: `El proceso «${job.name}» falla (${job.lastErrorCode}).` });
  }
  if (input.ai?.globalExhausted) alerts.push({ code: 'ai_budget', severity: 'warning', message: 'Presupuesto global de IA agotado: la IA con modelo está parada hasta el siguiente periodo.' });
  if ((input.ai?.uncertainReservations || 0) >= t.uncertain) alerts.push({ code: 'ai_uncertain', severity: 'warning', message: `Hay ${input.ai!.uncertainReservations} reservas de IA inciertas por conciliar.` });
  if ((input.ai?.providerErrorRate || 0) > t.providerErrorRate) alerts.push({ code: 'ai_provider', severity: 'warning', message: 'Un proveedor de IA está fallando más de lo normal.' });
  const sent = input.push?.sentLastHour || 0;
  const failed = input.push?.failedLastHour || 0;
  if (sent + failed >= 10 && failed / (sent + failed) > t.pushFailureRate) alerts.push({ code: 'push_failures', severity: 'warning', message: 'Fallan muchos envíos de avisos al móvil.' });
  if ((input.indexes?.missing || 0) > 0) alerts.push({ code: 'indexes', severity: 'critical', message: 'Faltan índices declarados.' });
  return alerts;
}
