/**
 * MACROFASE 06 (H.2): métricas en memoria del proceso (sin servicios externos). Por operación: peticiones,
 * errores 4xx/5xx y latencia (cubos). Se leen desde la administración protegida; no hay endpoint público.
 */
export const LATENCY_BUCKETS_MS = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, Infinity];

type OpStats = { count: number; client: number; server: number; buckets: number[]; totalMs: number; maxMs: number };

const ops = new Map<string, OpStats>();
const counters = new Map<string, number>();
let since = Date.now();

export function recordRequest(op: string, status: number, ms: number): void {
  let stats = ops.get(op);
  if (!stats) {
    if (ops.size >= 500) return; // cota de memoria: las rutas son finitas; esto solo protege de patrones raros
    stats = { count: 0, client: 0, server: 0, buckets: LATENCY_BUCKETS_MS.map(() => 0), totalMs: 0, maxMs: 0 };
    ops.set(op, stats);
  }
  stats.count += 1;
  if (status >= 500) stats.server += 1;
  else if (status >= 400) stats.client += 1;
  stats.totalMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
  const bucket = LATENCY_BUCKETS_MS.findIndex((limit) => ms <= limit);
  stats.buckets[bucket] += 1;
}

export function count(name: string, by = 1): void {
  counters.set(name, (counters.get(name) || 0) + by);
}

/** Percentil aproximado a partir de los cubos (límite superior del cubo donde cae). */
export function percentile(buckets: number[], p: number): number | null {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let seen = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    seen += buckets[i];
    if (seen / total >= p) return LATENCY_BUCKETS_MS[i] === Infinity ? LATENCY_BUCKETS_MS[i - 1] : LATENCY_BUCKETS_MS[i];
  }
  return null;
}

export type MetricsSnapshot = {
  since: string;
  requests: number;
  serverErrors: number;
  clientErrors: number;
  operations: { op: string; count: number; serverErrors: number; clientErrors: number; avgMs: number; p95Ms: number | null; maxMs: number }[];
  counters: Record<string, number>;
  memory: { rssMb: number; heapUsedMb: number };
  uptimeSeconds: number;
};

export function metricsSnapshot(): MetricsSnapshot {
  let requests = 0;
  let serverErrors = 0;
  let clientErrors = 0;
  const operations = [...ops].map(([op, s]) => {
    requests += s.count;
    serverErrors += s.server;
    clientErrors += s.client;
    return { op, count: s.count, serverErrors: s.server, clientErrors: s.client, avgMs: Math.round(s.totalMs / Math.max(1, s.count)), p95Ms: percentile(s.buckets, 0.95), maxMs: Math.round(s.maxMs) };
  });
  operations.sort((a, b) => b.count - a.count);
  const mem = process.memoryUsage();
  return {
    since: new Date(since).toISOString(),
    requests,
    serverErrors,
    clientErrors,
    operations,
    counters: Object.fromEntries(counters),
    memory: { rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576) },
    uptimeSeconds: Math.round(process.uptime()),
  };
}

export function resetMetrics(): void {
  ops.clear();
  counters.clear();
  since = Date.now();
}
