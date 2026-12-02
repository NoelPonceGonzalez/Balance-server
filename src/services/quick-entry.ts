import mongoose from 'mongoose';
import { Movement } from '../models/Movement.js';
import { roundMoney } from '../domain/finance.js';
import { flowKindAllowed } from '../domain/flows.js';
import { HttpError } from '../http.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';

/**
 * 5.H.5 — Avisos de solape para la entrada rápida. Solo lee: nunca borra, cambia ni bloquea movimientos.
 * El duplicado exacto (misma cuenta, tipo, fecha, importe y descripción) lo para el alta con 409 `duplicate`;
 * esto cubre lo que el duplicado exacto no ve:
 *   - grouped: otros movimientos agrupados de la misma cuenta, tipo y categoría cuyo periodo se cruza con este
 *     (p. ej. «compra de la semana» y «compra del mes» a la vez → se contaría dos veces).
 *   - single: movimientos sueltos de la misma cuenta, tipo y categoría con fecha dentro del periodo
 *     (ya apuntados uno a uno: el agrupado los repetiría).
 * Repetir a propósito (otra semana, otra categoría) no aparece aquí, y el usuario siempre puede seguir.
 */
export interface OverlapQuery {
  accountId: string;
  type: 'income' | 'expense';
  category: string;
  from: string;
  to: string;
  excludeId?: string | null;
}

export interface OverlapRow {
  id: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  period: { kind: string; from: string; to: string } | null;
}

export interface Overlaps {
  grouped: OverlapRow[];
  single: { count: number; total: number; items: OverlapRow[] };
}

function escaped(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LIMIT = 20;

function rowOf(doc: Record<string, unknown>): OverlapRow {
  const period = doc.period as OverlapRow['period'] | undefined;
  return {
    id: String(doc._id),
    date: String(doc.date),
    amount: Number(doc.amount),
    currency: String(doc.currency),
    description: String(doc.description || ''),
    period: period?.kind ? { kind: period.kind, from: period.from, to: period.to } : null,
  };
}

export async function findOverlaps(userId: string, query: OverlapQuery): Promise<Overlaps> {
  const category = query.category.trim();
  const same: Record<string, unknown> = {
    userId: new mongoose.Types.ObjectId(userId),
    accountId: new mongoose.Types.ObjectId(query.accountId),
    type: query.type,
    category: category ? new RegExp(`^\\s*${escaped(category)}\\s*$`, 'i') : { $in: ['', null] },
  };
  if (query.excludeId) same._id = { $ne: new mongoose.Types.ObjectId(query.excludeId) };
  const fields = '_id date amount currency description period';
  const [grouped, singles] = await Promise.all([
    Movement.find({ ...same, 'period.from': { $lte: query.to }, 'period.to': { $gte: query.from } })
      .select(fields)
      .sort({ date: -1 })
      .limit(LIMIT)
      .lean(),
    Movement.find({ ...same, 'period.kind': { $exists: false }, date: { $gte: query.from, $lte: query.to } })
      .select(fields)
      .sort({ date: -1 })
      .lean(),
  ]);
  return {
    grouped: grouped.map((doc) => rowOf(doc as Record<string, unknown>)),
    single: {
      count: singles.length,
      total: roundMoney(singles.reduce((sum, doc) => sum + Number(doc.amount || 0), 0)),
      items: singles.slice(0, 5).map((doc) => rowOf(doc as Record<string, unknown>)),
    },
  };
}

/**
 * MACROFASE 03 (2.1): cambia solo `flowKind` (clasificación para el análisis). No toca importes, saldos ni efectos:
 * no pasa por el libro. Con clave de idempotencia y comprobación de propiedad.
 */
export async function setFlowKindOnce(userId: string, id: string, flowKind: string | null, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string; flowKind: string | null }>> {
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const movement = await Movement.findOne({ _id: id, userId }).session(session);
    if (!movement) throw new HttpError(404, 'Ese movimiento no existe.');
    if (!flowKindAllowed(movement.type, flowKind)) throw new HttpError(400, 'Ese significado no encaja con el tipo de movimiento.', 'invalid_flow_kind');
    movement.set('flowKind', flowKind ?? undefined);
    await movement.save({ session });
    return { id, flowKind };
  });
}
