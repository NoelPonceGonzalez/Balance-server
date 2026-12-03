/**
 * MACROFASE 04 (A.4/A.5) — Implementaciones en MongoDB del presupuesto y del consumo.
 *
 * Reserva atómica por contador: `findOneAndUpdate({ key, used ≤ límite − importe }, { $inc })`. Si un ámbito no cabe se
 * deshacen los incrementos ya hechos y no se reserva nada. Dos procesos a la vez no pueden pasar un límite: el filtro
 * y el incremento son una sola operación por documento.
 */
import mongoose from 'mongoose';
import { AiBudgetCounter, AiReservation } from '../models/AiBudget.js';
import { AiUsage } from '../models/AiUsage.js';
import { requireIndexes } from '../services/required-indexes.js';
import { scopesFor, type BudgetLedger, type ReserveInput, type ReserveResult } from './budget.js';
import type { UsageRecord, UsageSink } from './usage.js';

/** Una reserva sin conciliar se libera pasado este tiempo (el gateway nunca tarda tanto). */
const HOLD_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

const isDuplicate = (error: unknown) => (error as { code?: number })?.code === 11000;

export class MongoBudgetLedger implements BudgetLedger {
  async reserve(input: ReserveInput): Promise<ReserveResult> {
    // Sin el índice único de la clave, dos contadores del mismo periodo partirían el límite: no se reserva (el
    // gateway lo trata como presupuesto no verificable y no hace la llamada).
    await requireIndexes(AiBudgetCounter, ['key_1']);
    const scopes = scopesFor(input);
    const done: { key: string; amount: number }[] = [];
    const rollback = async () => {
      for (const row of done) await AiBudgetCounter.updateOne({ key: row.key }, { $inc: { used: -row.amount } });
    };
    for (const row of scopes) {
      const amount = row.unit === 'runs' ? 1 : input.amount;
      // Mes: 70 días; día: 3 días. Lo suficiente para leer el consumo del periodo y no más.
      const expiresAt = new Date(Date.now() + (row.key.includes(':m:') ? 70 : 3) * DAY_MS);
      try {
        await AiBudgetCounter.updateOne({ key: row.key }, { $setOnInsert: { used: 0, unit: row.unit, expiresAt } }, { upsert: true });
      } catch (error) {
        if (!isDuplicate(error)) { await rollback(); throw error; }
      }
      if (amount === 0) continue;
      const updated = await AiBudgetCounter.findOneAndUpdate({ key: row.key, used: { $lte: row.limit - amount } }, { $inc: { used: amount } }, { new: true });
      if (!updated) {
        await rollback();
        return { ok: false, scope: row.scope };
      }
      done.push({ key: row.key, amount });
    }
    try {
      const reservation = await AiReservation.create({
        userId: input.userId,
        keys: scopes.map((row) => ({ key: row.key, amount: row.unit === 'runs' ? 1 : input.amount, unit: row.unit })),
        micro: input.amount,
        expiresAt: new Date(Date.now() + HOLD_MS),
      });
      return { ok: true, id: String(reservation._id) };
    } catch (error) {
      await rollback();
      throw error;
    }
  }

  async settle(id: string, actualMicro: number): Promise<void> {
    if (!mongoose.isValidObjectId(id)) return;
    const reservation = await AiReservation.findOneAndUpdate({ _id: id, status: 'held' }, { $set: { status: 'settled' } });
    if (!reservation) return;
    const delta = Math.max(0, Math.ceil(actualMicro)) - reservation.micro;
    if (delta === 0) return;
    for (const row of reservation.keys) {
      if (row.unit === 'runs') continue;
      await AiBudgetCounter.updateOne({ key: row.key }, { $inc: { used: delta } });
    }
  }

  async release(id: string): Promise<void> {
    if (!mongoose.isValidObjectId(id)) return;
    const reservation = await AiReservation.findOneAndUpdate({ _id: id, status: 'held' }, { $set: { status: 'released' } });
    if (!reservation) return;
    for (const row of reservation.keys) await AiBudgetCounter.updateOne({ key: row.key }, { $inc: { used: -(row.amount || 0) } });
  }

  async hold(id: string, reason: string): Promise<void> {
    if (!mongoose.isValidObjectId(id)) return;
    // Los contadores no se tocan: queda contado el peor caso. Sin caducidad: se concilia a mano.
    await AiReservation.updateOne({ _id: id, status: 'held' }, { $set: { status: 'uncertain', reason: reason.slice(0, 120), uncertainAt: new Date(), expiresAt: new Date(Date.now() + 400 * DAY_MS) } });
  }

  async reconcile(id: string, actualMicro: number): Promise<boolean> {
    if (!mongoose.isValidObjectId(id) || !Number.isFinite(actualMicro) || actualMicro < 0) return false;
    const reservation = await AiReservation.findOneAndUpdate({ _id: id, status: 'uncertain' }, { $set: { status: 'reconciled', reconciledAt: new Date(), actualMicro: Math.ceil(actualMicro) } });
    if (!reservation) return false;
    const delta = Math.ceil(actualMicro) - reservation.micro;
    if (delta !== 0) {
      for (const row of reservation.keys) {
        if (row.unit === 'runs') continue;
        await AiBudgetCounter.updateOne({ key: row.key }, { $inc: { used: delta } });
      }
    }
    return true;
  }

  async usage(userId: string, day: string, month: string) {
    const rows = await AiBudgetCounter.find({ key: { $in: [`u:${userId}:d:${day}`, `u:${userId}:m:${month}`, `u:${userId}:r:${day}`] } }).lean();
    const of = (key: string) => rows.find((row) => row.key === key)?.used ?? 0;
    return { day: of(`u:${userId}:d:${day}`), month: of(`u:${userId}:m:${month}`), runs: of(`u:${userId}:r:${day}`) };
  }
}

/**
 * Reservas que nadie concilió (proceso caído a mitad de una llamada): pasan a «inciertas» con el peor caso contado.
 * Antes se liberaban; MACROFASE 05 (I.6): no se libera nada que el proveedor haya podido cobrar. Idempotente.
 */
export async function sweepReservations(ledger = new MongoBudgetLedger()): Promise<number> {
  const stale = await AiReservation.find({ status: 'held', expiresAt: { $lt: new Date() } }).select('_id').limit(500).lean();
  for (const row of stale) await ledger.hold(String(row._id), 'sin conciliar (proceso interrumpido)');
  return stale.length;
}

export class MongoUsageSink implements UsageSink {
  async record(row: UsageRecord): Promise<void> {
    await AiUsage.create({ ...row, userId: new mongoose.Types.ObjectId(row.userId) });
  }
}
