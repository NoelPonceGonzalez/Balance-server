/**
 * MACROFASE 06 (M.2, B047): conciliación de reservas de IA inciertas con evidencia del proveedor.
 *
 * Una reserva queda «incierta» cuando el proveedor pudo cobrar y no se sabe cuánto (corte de red, tiempo agotado,
 * respuesta ilegible o un reinicio con la petición en vuelo). Se mantiene contada al peor caso hasta que una
 * persona la concilia con el coste real que muestra el panel del proveedor. Nunca se libera sola por falta de
 * información y nunca se inventa un coste: sin evidencia, no se concilia.
 */
import { AdminInputError, reconcileAmount } from './admin.js';

export type UncertainRow = { id: string; userId: string; micro: number; reason: string | null; uncertainAt: Date | null; provider?: string | null; model?: string | null };

export type UncertainSummary = {
  count: number;
  worstCaseMicro: number;
  oldestDays: number | null;
  byAge: { '<1d': number; '1-7d': number; '>7d': number };
  rows: { id: string; user: string; worstCaseUsd: number; reason: string | null; since: string | null; ageDays: number | null; provider: string | null; model: string | null }[];
};

/** Resumen para revisar: sin el identificador completo del usuario (solo el final, como en la herramienta local). */
export function summarizeUncertain(rows: UncertainRow[], now: Date): UncertainSummary {
  const byAge = { '<1d': 0, '1-7d': 0, '>7d': 0 };
  let oldest: number | null = null;
  const out = rows.map((row) => {
    const age = row.uncertainAt ? (now.getTime() - row.uncertainAt.getTime()) / 86_400_000 : null;
    if (age !== null) {
      if (age < 1) byAge['<1d'] += 1;
      else if (age <= 7) byAge['1-7d'] += 1;
      else byAge['>7d'] += 1;
      oldest = oldest === null ? age : Math.max(oldest, age);
    }
    return {
      id: row.id,
      user: `…${row.userId.slice(-6)}`,
      worstCaseUsd: row.micro / 1e6,
      reason: row.reason,
      since: row.uncertainAt ? row.uncertainAt.toISOString() : null,
      ageDays: age === null ? null : Math.floor(age),
      provider: row.provider ?? null,
      model: row.model ?? null,
    };
  });
  return { count: rows.length, worstCaseMicro: rows.reduce((sum, row) => sum + row.micro, 0), oldestDays: oldest === null ? null : Math.floor(oldest), byAge, rows: out };
}

export type ReconcileRequest = { usd: string; evidence: unknown; actor: unknown };

export type ReconcilePlan = { actualMicro: number; evidence: string; actor: string; deltaMicro: number; warning: string | null };

/** Valida una conciliación antes de escribir nada. */
export function planReconcile(reservation: { status: string; micro: number } | null, request: ReconcileRequest): ReconcilePlan {
  if (!reservation || reservation.status !== 'uncertain') throw new AdminInputError('Esa reserva no existe o no está incierta.');
  const evidence = typeof request.evidence === 'string' ? request.evidence.trim() : '';
  if (evidence.length < 4 || evidence.length > 200) {
    throw new AdminInputError('Falta la evidencia del proveedor (referencia del panel de uso o de la factura, 4–200 caracteres).');
  }
  const actor = typeof request.actor === 'string' ? request.actor.trim().slice(0, 80) : '';
  if (!actor) throw new AdminInputError('Falta quién concilia.');
  const actualMicro = reconcileAmount(request.usd);
  const deltaMicro = actualMicro - reservation.micro;
  const warning = actualMicro > reservation.micro * 3 && actualMicro > 0
    ? 'El coste real es más del triple del peor caso estimado: revisa el catálogo de precios.'
    : null;
  return { actualMicro, evidence, actor, deltaMicro, warning };
}
