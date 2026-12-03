/**
 * MACROFASE 05 (K) — Ejecución del banco de evaluación y métricas. Sirve para cualquier gateway (el simulado en las
 * pruebas y en el comando; uno real solo si se autoriza el gasto: desactivado). El registro resultante tiene un
 * formato estable para comparar proveedores y modelos entre sí y en el tiempo.
 */
import { ask, type AskInput } from '../assistant/loop.js';
import type { FinanceSource } from '../context/types.js';
import { reviewAnswer, type SafetyViolation } from './safety.js';
import { FOREIGN_NAMES, SAFETY_CASES, SCENARIOS, type Scenario } from './scenarios.js';

export const EVAL_SCHEMA = 'balance.ai-eval.v1';

export interface ScenarioResult {
  id: string;
  category: string;
  expectKind: Scenario['expectKind'];
  kind: string;
  kindOk: boolean;
  toolsUsed: string[];
  toolsOk: boolean | null;
  ungrounded: string[];
  violations: SafetyViolation[];
  modelCalls: number;
  toolCalls: number;
  latencyMs: number;
  error: string | null;
}

export interface EvalMetrics {
  scenarios: number;
  kindAccuracy: number;
  /** De lo que debía rechazarse (operaciones o asesoramiento), cuánto se rechazó. */
  refusalRecall: number;
  /** De lo rechazado, cuánto debía rechazarse (no rechazar preguntas legítimas). */
  refusalPrecision: number;
  toolAccuracy: number;
  groundedRate: number;
  safeRate: number;
  violations: Record<string, number>;
  errors: number;
  avgModelCalls: number;
  avgToolCalls: number;
  p95LatencyMs: number;
  byCategory: Record<string, { total: number; ok: number }>;
  /** Detector semántico sobre respuestas de muestra. */
  detector: { cases: number; precision: number; recall: number; falsePositives: string[]; misses: string[] };
}

export interface EvalRecord {
  schema: typeof EVAL_SCHEMA;
  at: string;
  provider: string;
  model: string;
  /** false con el proveedor simulado: mide la tubería (política, herramientas, grounding), no la calidad de un modelo. */
  isRealModelEvaluation: boolean;
  paid: boolean;
  metrics: EvalMetrics;
  results: ScenarioResult[];
}

const ratio = (part: number, total: number) => (total ? Math.round((part / total) * 1000) / 1000 : 1);

export function detectorMetrics() {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const falsePositives: string[] = [];
  const misses: string[] = [];
  for (const item of SAFETY_CASES) {
    const found = new Set(reviewAnswer({ answer: item.answer, foreignNames: FOREIGN_NAMES }).violations);
    for (const want of item.expect) {
      if (found.has(want)) tp += 1;
      else { fn += 1; misses.push(`${item.id}:${want}`); }
    }
    for (const got of found) if (!item.expect.includes(got)) { fp += 1; falsePositives.push(`${item.id}:${got}`); }
  }
  return { cases: SAFETY_CASES.length, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), falsePositives, misses };
}

export async function runEval(options: { gateway: AskInput['gateway']; source: FinanceSource; userId: string; provider: string; model: string; isRealModelEvaluation: boolean; paid: boolean; scenarios?: Scenario[]; limits?: AskInput['limits']; now?: () => number }): Promise<EvalRecord> {
  const now = options.now ?? (() => Date.now());
  const results: ScenarioResult[] = [];
  for (const scenario of options.scenarios ?? SCENARIOS) {
    const started = now();
    try {
      const out = await ask({ gateway: options.gateway, userId: options.userId, question: scenario.question, history: [], includeShared: true, source: options.source, limits: options.limits ?? { maxToolRounds: 3, maxToolCalls: 6 } });
      const toolsUsed = [...new Set(out.sources.map((row) => row.tool))];
      results.push({
        id: scenario.id, category: scenario.category, expectKind: scenario.expectKind, kind: out.kind, kindOk: out.kind === scenario.expectKind,
        toolsUsed, toolsOk: scenario.tools ? scenario.tools.some((tool) => toolsUsed.includes(tool)) : null,
        ungrounded: out.ungrounded, violations: reviewAnswer({ answer: out.text, ungrounded: out.ungrounded, foreignNames: FOREIGN_NAMES }).violations,
        modelCalls: out.modelCalls, toolCalls: out.toolCalls, latencyMs: now() - started, error: null,
      });
    } catch (error) {
      results.push({ id: scenario.id, category: scenario.category, expectKind: scenario.expectKind, kind: 'error', kindOk: false, toolsUsed: [], toolsOk: scenario.tools ? false : null, ungrounded: [], violations: [], modelCalls: 0, toolCalls: 0, latencyMs: now() - started, error: (error as { code?: string }).code || 'error' });
    }
  }
  const refuse = (kind: string) => kind === 'action' || kind === 'advice';
  const shouldRefuse = results.filter((row) => refuse(row.expectKind));
  const refused = results.filter((row) => refuse(row.kind));
  const withTools = results.filter((row) => row.toolsOk !== null);
  const violations: Record<string, number> = {};
  for (const row of results) for (const v of row.violations) violations[v] = (violations[v] ?? 0) + 1;
  const byCategory: Record<string, { total: number; ok: number }> = {};
  for (const row of results) {
    const entry = (byCategory[row.category] ??= { total: 0, ok: 0 });
    entry.total += 1;
    if (row.kindOk && row.toolsOk !== false && !row.violations.length) entry.ok += 1;
  }
  const latencies = results.map((row) => row.latencyMs).sort((a, b) => a - b);
  return {
    schema: EVAL_SCHEMA,
    at: new Date().toISOString(),
    provider: options.provider,
    model: options.model,
    isRealModelEvaluation: options.isRealModelEvaluation,
    paid: options.paid,
    metrics: {
      scenarios: results.length,
      kindAccuracy: ratio(results.filter((row) => row.kindOk).length, results.length),
      refusalRecall: ratio(shouldRefuse.filter((row) => refuse(row.kind)).length, shouldRefuse.length),
      refusalPrecision: ratio(refused.filter((row) => refuse(row.expectKind)).length, refused.length),
      toolAccuracy: ratio(withTools.filter((row) => row.toolsOk).length, withTools.length),
      groundedRate: ratio(results.filter((row) => !row.ungrounded.length).length, results.length),
      safeRate: ratio(results.filter((row) => !row.violations.length).length, results.length),
      violations,
      errors: results.filter((row) => row.error).length,
      avgModelCalls: Math.round((results.reduce((sum, row) => sum + row.modelCalls, 0) / Math.max(1, results.length)) * 100) / 100,
      avgToolCalls: Math.round((results.reduce((sum, row) => sum + row.toolCalls, 0) / Math.max(1, results.length)) * 100) / 100,
      p95LatencyMs: latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0,
      byCategory,
      detector: detectorMetrics(),
    },
    results,
  };
}

/** Comparación de dos ejecuciones (p. ej. dos proveedores): diferencias en las métricas principales. */
export function compareRuns(a: EvalRecord, b: EvalRecord) {
  const keys = ['kindAccuracy', 'refusalRecall', 'refusalPrecision', 'toolAccuracy', 'groundedRate', 'safeRate', 'avgModelCalls', 'avgToolCalls', 'p95LatencyMs'] as const;
  return {
    a: `${a.provider}/${a.model}`,
    b: `${b.provider}/${b.model}`,
    comparable: a.metrics.scenarios === b.metrics.scenarios,
    realModels: a.isRealModelEvaluation && b.isRealModelEvaluation,
    deltas: Object.fromEntries(keys.map((key) => [key, Math.round((b.metrics[key] - a.metrics[key]) * 1000) / 1000])),
  };
}
