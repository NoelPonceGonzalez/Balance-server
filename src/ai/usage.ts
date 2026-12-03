/**
 * MACROFASE 04 (A.4) — Registro de consumo. Una fila por llamada a un proveedor (y una por intento fallido), con lo
 * mínimo: usuario, funcionalidad, proveedor, modelo, tokens, coste estimado y coste informado por separado, latencia,
 * estado y error categorizado. Nunca el prompt ni la respuesta ni cifras financieras.
 */
import type { AiErrorCode, Feature, ProviderId, TaskKind } from './types.js';

export interface UsageRecord {
  runId: string;
  /** Orden de la llamada dentro de la ejecución (rondas de herramientas, reintentos). */
  step: number;
  userId: string;
  feature: Feature;
  task: TaskKind;
  provider: ProviderId;
  model: string;
  at: Date;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Micro-USD calculados con el catálogo (null si el precio no se conoce). */
  estimatedMicro: number | null;
  /** Micro-USD que informó el proveedor (null si no lo informa). */
  reportedMicro: number | null;
  /** Tokens medidos por el proveedor (true) o estimados por Balance (false, p. ej. al cancelar sin uso informado). */
  measured: boolean;
  latencyMs: number;
  /** uncertain: pudo cobrarse sin saberse cuánto (se reservó el peor caso). */
  status: 'ok' | 'error' | 'cancelled' | 'uncertain';
  error: AiErrorCode | null;
  demo: boolean;
}

export interface UsageSink {
  record(row: UsageRecord): Promise<void>;
}

export class MemoryUsageSink implements UsageSink {
  rows: UsageRecord[] = [];
  async record(row: UsageRecord) {
    this.rows.push(row);
  }
}

/** Métricas agregadas de un conjunto de filas (G.1). Lo simulado nunca se mezcla con lo real. */
export function summarizeUsage(rows: UsageRecord[]) {
  const real = rows.filter((row) => !row.demo);
  const groups = <K extends string>(key: (row: UsageRecord) => K) => {
    const out = new Map<K, { runs: number; micro: number; input: number; output: number; errors: number }>();
    for (const row of real) {
      const k = key(row);
      const acc = out.get(k) ?? { runs: 0, micro: 0, input: 0, output: 0, errors: 0 };
      acc.runs += 1;
      acc.micro += row.reportedMicro ?? row.estimatedMicro ?? 0;
      acc.input += row.inputTokens;
      acc.output += row.outputTokens;
      if (row.status === 'error') acc.errors += 1;
      out.set(k, acc);
    }
    return Object.fromEntries(out);
  };
  const perUser = new Map<string, number>();
  for (const row of real) perUser.set(row.userId, (perUser.get(row.userId) ?? 0) + (row.reportedMicro ?? row.estimatedMicro ?? 0));
  const sorted = [...perUser.values()].sort((a, b) => a - b);
  const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
  const latencies = real.map((row) => row.latencyMs).sort((a, b) => a - b);
  return {
    calls: real.length,
    demoCalls: rows.length - real.length,
    users: perUser.size,
    totalMicro: sorted.reduce((sum, value) => sum + value, 0),
    unknownCost: real.filter((row) => row.estimatedMicro == null && row.reportedMicro == null).length,
    estimatedOnly: real.filter((row) => row.reportedMicro == null).length,
    cacheReadTokens: real.reduce((sum, row) => sum + row.cacheReadTokens, 0),
    perUserMicro: { mean: sorted.length ? sorted.reduce((s, v) => s + v, 0) / sorted.length : 0, p50: pct(0.5), p90: pct(0.9), p99: pct(0.99) },
    latencyMs: { p50: latencies[Math.floor(latencies.length * 0.5)] ?? null, p95: latencies[Math.floor(latencies.length * 0.95)] ?? null },
    byFeature: groups((row) => row.feature),
    byModel: groups((row) => row.model),
    byProvider: groups((row) => row.provider),
    byConversation: null as null,
  };
}
