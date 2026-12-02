/**
 * Bloque D — Contratos de lectura financieros. Cada cifra dice de dónde sale, qué cubre y qué falta, para que una
 * pantalla (o, más adelante, la inteligencia de la etapa 06) distinga un cálculo completo de una estimación o de un
 * dato ausente. Son tipos y ayudantes puros: no hay otra base de datos ni almacén; los servicios los rellenan a partir
 * del libro, el mercado y lo que el usuario apunta a mano.
 */
import { roundMoney } from './finance.js';

/** De dónde sale una cifra. */
export type Origin = 'ledger' | 'market' | 'manual' | 'plan' | 'derived';

export interface Coverage {
  /** true si no falta ningún dato para la cifra. */
  complete: boolean;
  /** Qué falta, en palabras para el usuario (p. ej. «Piso: sin valoración», «Cuenta USD: sin tipo de cambio»). */
  missing: string[];
}

export interface Figure {
  /** En euros. null = no se puede calcular (no se inventa ni se pone a cero). */
  eur: number | null;
  coverage: Coverage;
  origin: Origin[];
  /** true si es una estimación identificada (no un dato registrado). */
  estimate?: boolean;
}

export interface ContractMeta {
  /** Siempre el usuario autenticado: los contratos nunca mezclan usuarios. */
  scope: string;
  /** Fecha de referencia (día del usuario). */
  asOf: string;
  currency: 'EUR';
}

export function emptyFigure(origin: Origin[] = []): Figure {
  return { eur: 0, coverage: { complete: true, missing: [] }, origin: [...origin] };
}

/** Suma una parte. Una parte desconocida deja la cifra incompleta, pero no la anula: se ve lo que sí se sabe. */
export function addTo(target: Figure, eur: number | null, missing: string, origin?: Origin): void {
  if (origin && !target.origin.includes(origin)) target.origin.push(origin);
  if (eur == null || !Number.isFinite(eur)) {
    target.coverage.complete = false;
    if (missing && !target.coverage.missing.includes(missing)) target.coverage.missing.push(missing);
    return;
  }
  target.eur = roundMoney((target.eur ?? 0) + eur);
}

export function merge(...parts: Figure[]): Figure {
  const out = emptyFigure();
  for (const part of parts) {
    for (const origin of part.origin) if (!out.origin.includes(origin)) out.origin.push(origin);
    if (part.eur == null) out.eur = null;
    else if (out.eur != null) out.eur = roundMoney(out.eur + part.eur);
    if (!part.coverage.complete) out.coverage.complete = false;
    for (const item of part.coverage.missing) if (!out.coverage.missing.includes(item)) out.coverage.missing.push(item);
    if (part.estimate) out.estimate = true;
  }
  return out;
}

/** Proporción con denominador explícito. null si el denominador no es positivo (no hay porcentajes engañosos). */
export function shareOf(part: number, denominator: number | null): number | null {
  if (denominator == null || !Number.isFinite(denominator) || !(denominator > 0) || !Number.isFinite(part)) return null;
  return part / denominator;
}
