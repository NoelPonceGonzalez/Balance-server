/**
 * B028 / 3.I (cierre de la etapa 03): propuestas de reparación con ensayo (dry-run). Reglas:
 *  - nunca se inventan movimientos ni se cambian importes para cuadrar el patrimonio;
 *  - solo es `safe` lo que se deduce de los propios datos sin suponer nada (referencias rotas, una orden «ejecutando»
 *    cuya compra existe y es suya); lo demás es `review` y lo decide el propietario;
 *  - aplicar re-comprueba cada condición dentro de una transacción (si algo cambió, no se toca) y no borra datos.
 * Quien llama decide si aplica; el script `repair.ts` solo aplica fuera de producción.
 */
import mongoose from 'mongoose';
import { Movement } from '../models/Movement.js';
import { LimitOrder } from '../models/LimitOrder.js';
import { Receipt } from '../models/Receipt.js';
import { Plan } from '../models/Plan.js';

export type Confidence = 'safe' | 'review';
export interface RepairProposal {
  check: string;
  confidence: Confidence;
  description: string;
  ids: string[];
  /** Solo en `safe`: el cambio exacto, con la condición que debe seguir cumpliéndose. */
  action?: { collection: 'pat_movements' | 'pat_limit_orders' | 'pat_receipts' | 'pat_plans'; filter: Record<string, unknown>; update: Record<string, unknown> }[];
}

const oid = (value: string) => new mongoose.Types.ObjectId(value);
const id = (value: unknown) => (value == null ? '' : String(value));

export async function proposeRepairs(userId: string): Promise<RepairProposal[]> {
  const uid = oid(userId);
  const [orders, movements, receipts, trips] = await Promise.all([
    LimitOrder.find({ userId }).lean(),
    Movement.find({ userId }).select('type amount date quantity accountId holdingId limitOrderId receiptId').lean(),
    Receipt.find({ userId }).select('lines').lean(),
    Plan.find({ kind: 'gastos', 'members.userId': userId }).select('tripExpenses').lean(),
  ]);
  const proposals: RepairProposal[] = [];
  const moves = new Map(movements.map((row) => [id(row._id), row]));
  const ordersById = new Set(orders.map((row) => id(row._id)));
  const linkedTo = new Map<string, string[]>();
  for (const order of orders) if (order.movementId) linkedTo.set(order.movementId, [...(linkedTo.get(order.movementId) || []), id(order._id)]);

  for (const order of orders) {
    const orderId = id(order._id);
    const own = movements.filter((row) => id(row.limitOrderId) === orderId);
    const pointed = order.movementId ? moves.get(order.movementId) : undefined;
    if (order.status === 'filling') {
      const buy = own[0] ?? pointed;
      const usable = buy && buy.type === 'buy' && id(buy.accountId) === id(order.accountId) && id(buy.holdingId) === id(order.holdingId) && (linkedTo.get(id(buy._id)) || [orderId]).every((other) => other === orderId) && (!buy.limitOrderId || id(buy.limitOrderId) === orderId);
      if (usable && own.length <= 1) {
        proposals.push({
          check: 'legacy_filling_order',
          confidence: 'safe',
          description: 'La compra de esta orden existe y es suya: la orden pasa a «ejecutada» y la compra queda enlazada.',
          ids: [orderId, id(buy._id)],
          action: [
            { collection: 'pat_limit_orders', filter: { _id: order._id, userId: uid, status: 'filling' }, update: { $set: { status: 'filled', movementId: id(buy._id), filledAt: order.filledAt ?? new Date(`${buy.date}T12:00:00Z`), ...(buy.quantity ? { quantity: buy.quantity } : {}) } } },
            { collection: 'pat_movements', filter: { _id: buy._id, userId: uid, $or: [{ limitOrderId: { $exists: false } }, { limitOrderId: null }, { limitOrderId: order._id }] }, update: { $set: { limitOrderId: order._id } } },
          ],
        });
      } else {
        proposals.push({ check: 'legacy_filling_order', confidence: 'review', description: 'Orden «ejecutando» sin una compra suya demostrable. ¿Se compró? Si no, cancelarla; si sí, indicar la compra. No se inventa ninguna.', ids: [orderId] });
      }
      continue;
    }
    if (order.status === 'filled' && own.length === 0 && !pointed) {
      const candidates = movements.filter((row) => row.type === 'buy' && !row.limitOrderId && id(row.accountId) === id(order.accountId) && id(row.holdingId) === id(order.holdingId) && Math.abs(row.amount - order.spendEur) <= Math.max(0.01, order.spendEur * 0.005) && !linkedTo.has(id(row._id)));
      proposals.push({
        check: 'filled_order_without_movement',
        confidence: 'review',
        description: candidates.length === 1
          ? 'Orden ejecutada sin compra enlazada; hay UNA compra que encaja (misma cuenta, moneda e importe). Confirmar antes de enlazar.'
          : `Orden ejecutada sin compra enlazada; ${candidates.length} compras encajan. Sin información suficiente: revisar a mano.`,
        ids: [orderId, ...candidates.map((row) => id(row._id))],
      });
    }
  }
  for (const [movementId, owners] of linkedTo) {
    if (owners.length > 1) proposals.push({ check: 'movement_shared_by_orders', confidence: 'review', description: 'Varias órdenes apuntan a la misma compra (RF1, anterior a 3.B). Solo una puede quedársela; las demás no tienen compra demostrable.', ids: [movementId, ...owners] });
  }
  for (const row of movements) {
    if (row.limitOrderId && !ordersById.has(id(row.limitOrderId))) {
      proposals.push({ check: 'movement_orphan_limit_order', confidence: 'safe', description: 'La compra apunta a una orden que ya no existe: se quita la referencia (la compra no cambia).', ids: [id(row._id)], action: [{ collection: 'pat_movements', filter: { _id: row._id, userId: uid, limitOrderId: row.limitOrderId }, update: { $unset: { limitOrderId: '' } } }] });
    }
  }
  const receiptIds = new Set(receipts.map((row) => id(row._id)));
  for (const row of movements) {
    if (row.receiptId && !receiptIds.has(id(row.receiptId))) {
      proposals.push({ check: 'movement_missing_receipt', confidence: 'safe', description: 'El gasto apunta a un justificante que ya no existe: se quita la referencia (el gasto no cambia).', ids: [id(row._id)], action: [{ collection: 'pat_movements', filter: { _id: row._id, userId: uid, receiptId: row.receiptId }, update: { $unset: { receiptId: '' } } }] });
    }
  }
  for (const receipt of receipts) {
    const gone = (receipt.lines || []).filter((line) => !moves.has(id(line.movementId))).map((line) => line.movementId);
    if (gone.length) {
      proposals.push({ check: 'receipt_line_without_movement', confidence: 'safe', description: 'Líneas del justificante cuyo gasto ya se borró: se quitan esas líneas (la foto se conserva).', ids: [id(receipt._id), ...gone.map(id)], action: [{ collection: 'pat_receipts', filter: { _id: receipt._id, userId: uid }, update: { $pull: { lines: { movementId: { $in: gone } } } } }] });
    }
  }
  for (const trip of trips) {
    for (const row of (trip.tripExpenses || []) as { _id?: unknown; paidBy?: unknown; charge?: string; chargeMovementId?: string }[]) {
      if (row.charge === 'done' && id(row.paidBy) === userId && row.chargeMovementId && !moves.has(row.chargeMovementId)) {
        proposals.push({
          check: 'trip_charge_missing',
          confidence: 'safe',
          description: 'El gasto del reparto figura como restado del banco, pero ese movimiento se borró: queda como gasto sin cargo (el banco ya no lo tiene).',
          ids: [id(trip._id), id(row._id), row.chargeMovementId],
          action: [{ collection: 'pat_plans', filter: { _id: trip._id, tripExpenses: { $elemMatch: { _id: row._id, charge: 'done', chargeMovementId: row.chargeMovementId } } }, update: { $set: { 'tripExpenses.$.charge': 'none', 'tripExpenses.$.chargeMovementId': '', 'tripExpenses.$.chargeAccountId': null } } }],
        });
      }
    }
  }
  return proposals;
}

/**
 * Aplica SOLO las propuestas `safe`, en una transacción, re-comprobando cada condición. Devuelve cuántos documentos
 * cambió cada una (0 = algo cambió desde el ensayo y no se tocó). No crea ni borra documentos.
 */
export async function applySafeRepairs(proposals: RepairProposal[]): Promise<{ check: string; ids: string[]; modified: number }[]> {
  const session = await mongoose.startSession();
  const done: { check: string; ids: string[]; modified: number }[] = [];
  try {
    await session.withTransaction(async () => {
      done.length = 0;
      for (const proposal of proposals) {
        if (proposal.confidence !== 'safe' || !proposal.action) continue;
        let modified = 0;
        for (const step of proposal.action) {
          const collection = mongoose.connection.collection(step.collection);
          const result = await collection.updateOne(step.filter, step.update, { session });
          modified += result.modifiedCount;
        }
        done.push({ check: proposal.check, ids: proposal.ids, modified });
      }
    });
  } finally {
    await session.endSession();
  }
  return done;
}
