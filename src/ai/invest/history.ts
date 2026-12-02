/**
 * MACROFASE 04 (E) — Evidencia y evaluación histórica de las observaciones. Se guarda una foto mínima (cifras, no
 * textos ni nombres) cuando se generan, como mucho una por tipo y día, para poder ver después cómo evolucionó cada
 * cifra. Solo se describe la evolución: no se atribuye a la observación ni se puntúa como acierto.
 */
import type { Observation, PortfolioAnalytics } from './analytics.js';

export const RULES_VERSION = 'invest-rules-2026-12-02';

export interface InsightSnapshot {
  kind: Observation['kind'];
  day: string;
  metrics: Record<string, number | null>;
  rulesVersion: string;
}

export function metricsOf(analytics: PortfolioAnalytics): Record<string, number | null> {
  return {
    value: analytics.value,
    top1Share: analytics.top1?.share ?? null,
    effectiveN: analytics.effectiveN,
    nonEurShare: analytics.nonEurShare,
    cryptoShare: analytics.cryptoShare,
    costUnknown: analytics.costUnknown,
  };
}

export function snapshotsFor(observations: Observation[], analytics: PortfolioAnalytics): InsightSnapshot[] {
  const metrics = metricsOf(analytics);
  return observations.map((row) => ({ kind: row.kind, day: analytics.asOf, metrics, rulesVersion: RULES_VERSION }));
}

const WATCH: Record<Observation['kind'], { metric: string; label: string }> = {
  concentration: { metric: 'top1Share', label: 'Peso de la mayor posición' },
  currency: { metric: 'nonEurShare', label: 'Peso en monedas distintas del euro' },
  crypto: { metric: 'cryptoShare', label: 'Peso de criptomonedas' },
  'profile-gap': { metric: 'cryptoShare', label: 'Peso de criptomonedas' },
  'data-quality': { metric: 'costUnknown', label: 'Posiciones sin coste conocido' },
  liquidity: { metric: 'value', label: 'Valor de las posiciones' },
};

export interface Evolution {
  kind: Observation['kind'];
  label: string;
  since: string;
  then: number | null;
  now: number | null;
  unit: '%' | 'count' | 'EUR';
  note: string;
}

/** Primera foto de cada tipo frente a la cartera actual. */
export function evaluate(history: InsightSnapshot[], current: PortfolioAnalytics): Evolution[] {
  const now = metricsOf(current);
  const first = new Map<string, InsightSnapshot>();
  for (const row of [...history].sort((a, b) => a.day.localeCompare(b.day))) if (!first.has(row.kind)) first.set(row.kind, row);
  return [...first.values()].map((row) => {
    const watch = WATCH[row.kind];
    const unit: Evolution['unit'] = watch.metric === 'costUnknown' ? 'count' : watch.metric === 'value' ? 'EUR' : '%';
    return {
      kind: row.kind, label: watch.label, since: row.day, then: row.metrics[watch.metric] ?? null, now: now[watch.metric] ?? null, unit,
      note: row.rulesVersion === RULES_VERSION ? 'Evolución de la cifra; no indica que la observación la causara.' : 'Reglas distintas a las actuales: compara con cautela.',
    };
  });
}
