/**
 * MACROFASE 03 (F) — Índice del contexto financiero para la futura inteligencia (etapa 06). Puro y sin IA.
 * Cada área lleva lo mismo: usuario (alcance), fecha de referencia, moneda, origen, cobertura, calidad, antigüedad,
 * lo que se desconoce y si es dato confirmado, previsión o mezcla. No es un endpoint genérico: lo rellena el
 * servicio a partir de los contratos existentes. Dependencia registrada: AI Gateway Foundation antes de cualquier
 * asistente o modelo remoto (no implementado aquí).
 */
import type { Coverage, Origin } from './contracts.js';

export const CONTEXT_AREAS = [
  'wealth', 'liabilities', 'liquidity', 'investments', 'returns', 'concentration', 'income', 'expenses',
  'budgets', 'savings', 'goals', 'commitments', 'reserves', 'tax', 'documents', 'shared',
] as const;
export type ContextArea = (typeof CONTEXT_AREAS)[number];

export type Quality = 'complete' | 'partial' | 'estimated' | 'unknown';
export type Basis = 'confirmed' | 'forecast' | 'mixed';

export interface ContextItem {
  area: ContextArea;
  /** Siempre el usuario autenticado; en lo compartido, solo su posición. */
  scope: 'user' | 'user-share';
  asOf: string;
  currency: 'EUR';
  origin: Origin[];
  coverage: Coverage;
  quality: Quality;
  /** Días desde el dato más reciente que sostiene el área (null si no hay fecha). */
  ageDays: number | null;
  unknowns: string[];
  basis: Basis;
  /** Resumen numérico del área (euros o recuentos), sin listas ni datos de terceros. */
  values: Record<string, number | string | boolean | null>;
}

export function ageDays(asOf: string, latest: string | null | undefined): number | null {
  if (!latest) return null;
  const days = Math.round((Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`) - Date.parse(`${latest.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  return Number.isFinite(days) ? Math.max(0, days) : null;
}

export function qualityOf(coverage: Coverage, options: { estimate?: boolean; empty?: boolean } = {}): Quality {
  if (options.empty) return 'unknown';
  if (!coverage.complete) return 'partial';
  return options.estimate ? 'estimated' : 'complete';
}

export function contextItem(area: ContextArea, input: {
  asOf: string; origin: Origin[]; coverage: Coverage; basis: Basis; values: ContextItem['values'];
  latest?: string | null; estimate?: boolean; empty?: boolean; unknowns?: string[]; shared?: boolean;
}): ContextItem {
  const unknowns = [...new Set([...(input.unknowns || []), ...input.coverage.missing])];
  return {
    area,
    scope: input.shared ? 'user-share' : 'user',
    asOf: input.asOf,
    currency: 'EUR',
    origin: [...new Set(input.origin)],
    coverage: { complete: input.coverage.complete && unknowns.length === 0, missing: unknowns },
    quality: qualityOf({ complete: input.coverage.complete && unknowns.length === 0, missing: unknowns }, { estimate: input.estimate, empty: input.empty }),
    ageDays: ageDays(input.asOf, input.latest),
    unknowns,
    basis: input.basis,
    values: input.values,
  };
}

/** Dependencia de etapa registrada en el contrato para que nadie conecte un modelo sin la pasarela. */
export const AI_DEPENDENCY = 'AI Gateway Foundation (MACROFASE 04) antes de cualquier asistente o modelo remoto; este contexto no sale del servidor.';
