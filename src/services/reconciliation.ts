/**
 * Reconciliación (3.I). SOLO LECTURA: ninguna función de este archivo escribe, corrige ni borra. Devuelve un informe
 * estructurado para que el propietario decida. Las correcciones, si hacen falta, son otra operación aprobada aparte.
 */
import mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { LimitOrder } from '../models/LimitOrder.js';
import { Receipt } from '../models/Receipt.js';
import { Plan } from '../models/Plan.js';
import { IdempotencyRecord } from '../models/IdempotencyRecord.js';
import { roundMoney, roundQty } from '../domain/finance.js';
import { QUANTITY_TOLERANCE, sameMoney } from '../domain/precision.js';

export type Severity = 'error' | 'warning' | 'info';
/**
 * B028 / 3.I (cierre): `confirmed` = los datos se contradicen entre sí (se puede demostrar con lo guardado);
 * `insufficient_history` = posición o saldo histórico sin información suficiente (apertura, altas anteriores a la traza,
 * duplicados posibles): se informa, no se «arregla».
 */
export type Basis = 'confirmed' | 'insufficient_history';
const HISTORY_CHECKS = new Set(['possible_duplicate_movements', 'same_receipt_photo', 'balance_not_explained_by_ledger', 'quantity_not_explained', 'negative_balance', 'movement_not_applied', 'legacy_filling_order']);

export interface Finding {
  check: string;
  severity: Severity;
  basis?: Basis;
  message: string;
  ids: string[];
  detail?: Record<string, unknown>;
}
export interface ReconciliationReport {
  userId: string;
  generatedAt: string;
  readOnly: true;
  counts: Record<string, number>;
  findings: Finding[];
  summary: Record<Severity, number>;
}

type Effects = {
  applied?: boolean;
  accountDeltas?: { accountId: string; amount: number }[];
  holding?: { holdingId: string; quantityDelta: number } | null;
  counterHolding?: { holdingId: string; quantityDelta: number } | null;
} | null;

const id = (value: unknown) => (value == null ? '' : String(value));

/** Informe de un usuario. No modifica nada. */
export async function reconcileUser(userId: string): Promise<ReconciliationReport> {
  const [accounts, holdings, movements, orders, receipts, plans] = await Promise.all([
    Account.find({ userId }).select('balance currency archived balanceCorrections').lean(),
    Holding.find({ userId }).select('quantity accountId corrections').lean(),
    Movement.find({ userId }).select('type date amount accountId counterAccountId holdingId counterHoldingId limitOrderId receiptId applyToBalances effects description fingerprint').lean(),
    LimitOrder.find({ userId }).select('status movementId accountId holdingId asset spendEur limitPrice limitCurrency').lean(),
    Receipt.find({ userId }).select('lines accountId imageHash').lean(),
    Plan.find({ $or: [{ userId }, { 'members.userId': userId }] }).select('userId kind cashMoves tripExpenses').lean(),
  ]);
  const findings: Finding[] = [];
  const add = (f: Finding) => { if (f.ids.length) findings.push(f); };

  const accountIds = new Set(accounts.map((a) => id(a._id)));
  const holdingIds = new Set(holdings.map((h) => id(h._id)));
  const movementIds = new Set(movements.map((m) => id(m._id)));
  const receiptIds = new Set(receipts.map((r) => id(r._id)));
  const orderIds = new Set(orders.map((o) => id(o._id)));

  // 1. Posibles duplicados: misma cuenta, tipo, fecha, importe y texto. Informativo: pueden ser legítimos (dos cafés).
  const groups = new Map<string, string[]>();
  for (const m of movements) {
    const key = [id(m.accountId), m.type, m.date, roundMoney(Number(m.amount)).toFixed(2), (m.description || '').trim().toLowerCase(), id(m.holdingId)].join('|');
    groups.set(key, [...(groups.get(key) || []), id(m._id)]);
  }
  for (const [key, ids] of groups) {
    if (ids.length > 1) add({ check: 'possible_duplicate_movements', severity: 'info', message: 'Movimientos iguales (cuenta, tipo, fecha, importe y texto). Revisar si son dos operaciones reales.', ids, detail: { key } });
  }

  // 2. Órdenes límite.
  const byOrder = new Map<string, string[]>();
  for (const m of movements) if (m.limitOrderId) byOrder.set(id(m.limitOrderId), [...(byOrder.get(id(m.limitOrderId)) || []), id(m._id)]);
  for (const o of orders) {
    const linked = byOrder.get(id(o._id)) || [];
    const legacy = o.movementId && movementIds.has(o.movementId) ? [o.movementId] : [];
    if (o.status === 'filled' && linked.length === 0 && legacy.length === 0) {
      add({ check: 'filled_order_without_movement', severity: 'error', message: 'Orden ejecutada sin movimiento de compra.', ids: [id(o._id)] });
    }
    if (o.status === 'filling') add({ check: 'legacy_filling_order', severity: 'warning', message: 'Orden en «ejecutando» (estado heredado). No se reabre sola: revisar si la compra se apuntó.', ids: [id(o._id)], detail: { movementId: o.movementId || null } });
    if ((o.status === 'open' || o.status === 'cancelled' || o.status === 'reverted') && linked.length > 0) {
      add({ check: 'non_filled_order_with_movement', severity: 'error', message: `Orden en estado ${o.status} con movimiento enlazado.`, ids: [id(o._id), ...linked] });
    }
  }
  for (const [orderId, ids] of byOrder) {
    if (ids.length > 1) add({ check: 'order_with_several_movements', severity: 'error', message: 'Una orden con más de un movimiento (bloquea limit_order_unique).', ids: [orderId, ...ids] });
    if (!orderIds.has(orderId)) add({ check: 'movement_orphan_limit_order', severity: 'warning', message: 'Movimiento enlazado a una orden que ya no existe.', ids, detail: { limitOrderId: orderId } });
  }
  const orderByMovement = new Map<string, string[]>();
  for (const o of orders) if (o.movementId) orderByMovement.set(o.movementId, [...(orderByMovement.get(o.movementId) || []), id(o._id)]);
  for (const [movementId, ids] of orderByMovement) if (ids.length > 1) add({ check: 'movement_shared_by_orders', severity: 'error', message: 'Un movimiento compartido por varias órdenes.', ids: [movementId, ...ids] });

  // 3. Referencias huérfanas.
  const orphan = (check: string, message: string, ids: string[]) => add({ check, severity: 'warning', message, ids });
  orphan('movement_missing_account', 'Movimiento cuya cuenta no existe.', movements.filter((m) => !accountIds.has(id(m.accountId))).map((m) => id(m._id)));
  orphan('movement_missing_counter_account', 'Traspaso cuya cuenta destino no existe.', movements.filter((m) => m.counterAccountId && !accountIds.has(id(m.counterAccountId))).map((m) => id(m._id)));
  orphan('movement_missing_holding', 'Movimiento cuya pieza no existe.', movements.filter((m) => (m.holdingId && !holdingIds.has(id(m.holdingId))) || (m.counterHoldingId && !holdingIds.has(id(m.counterHoldingId)))).map((m) => id(m._id)));
  orphan('movement_missing_receipt', 'Movimiento enlazado a un tique que no existe.', movements.filter((m) => m.receiptId && !receiptIds.has(id(m.receiptId))).map((m) => id(m._id)));
  orphan('holding_missing_account', 'Pieza cuya cuenta no existe.', holdings.filter((h) => h.accountId && !accountIds.has(id(h.accountId))).map((h) => id(h._id)));
  orphan('order_missing_account_or_holding', 'Orden límite abierta cuya cuenta o pieza no existe.', orders.filter((o) => o.status === 'open' && (!accountIds.has(id(o.accountId)) || !holdingIds.has(id(o.holdingId)))).map((o) => id(o._id)));

  // 4. Tiques.
  for (const r of receipts) {
    const lines = r.lines || [];
    if (lines.length === 0) add({ check: 'empty_receipt', severity: 'warning', message: 'Justificante sin líneas.', ids: [id(r._id)] });
    const missing = lines.filter((line) => !movementIds.has(id(line.movementId))).map((line) => id(line.movementId));
    if (missing.length) add({ check: 'receipt_line_without_movement', severity: 'warning', message: 'Línea de tique cuyo gasto no existe.', ids: [id(r._id), ...missing] });
  }
  const hashes = new Map<string, string[]>();
  for (const r of receipts) if (r.imageHash) hashes.set(r.imageHash, [...(hashes.get(r.imageHash) || []), id(r._id)]);
  for (const ids of hashes.values()) if (ids.length > 1) add({ check: 'same_receipt_photo', severity: 'info', message: 'La misma foto en varios justificantes (confirmado como duplicado por el usuario o anterior a 3.F).', ids });

  // 5. Planes y repartos: solo los movimientos de este usuario.
  for (const p of plans) {
    for (const move of p.cashMoves || []) {
      if (id(p.userId) === userId && !movementIds.has(id(move.movementId))) add({ check: 'plan_cash_move_missing', severity: 'warning', message: 'Movimiento de efectivo del plan que ya no existe.', ids: [id(p._id), id(move.movementId)] });
    }
    for (const row of (p.tripExpenses || []) as { _id?: unknown; paidBy?: unknown; charge?: string; chargeMovementId?: string }[]) {
      if (row.charge === 'done' && id(row.paidBy) === userId && row.chargeMovementId && !movementIds.has(row.chargeMovementId)) {
        add({ check: 'trip_charge_missing', severity: 'error', message: 'Gasto de reparto marcado como cargado cuyo movimiento no existe.', ids: [id(p._id), id(row._id), row.chargeMovementId] });
      }
    }
  }

  // 6. Traspasos incompletos y efectos.
  for (const m of movements) {
    const effects = m.effects as Effects;
    if (m.type === 'transfer' && !m.counterAccountId && !m.counterHoldingId) add({ check: 'transfer_without_destination', severity: 'warning', message: 'Traspaso sin cuenta ni pieza de destino.', ids: [id(m._id)] });
    if (m.applyToBalances !== false && effects && effects.applied === false) add({ check: 'movement_not_applied', severity: 'info', message: 'Movimiento que debía mover saldo y no lo movió (efectos no aplicados).', ids: [id(m._id)] });
  }

  // 7. Reconstrucción. El saldo de apertura y las correcciones directas no están en el libro: la parte «no explicada»
  //    es informativa, no un error. Se informa por cuenta y pieza para que el propietario compare.
  const accountDelta = new Map<string, number>();
  const holdingDelta = new Map<string, number>();
  for (const m of movements) {
    const effects = m.effects as Effects;
    if (!effects?.applied) continue;
    for (const d of effects.accountDeltas || []) accountDelta.set(id(d.accountId), (accountDelta.get(id(d.accountId)) || 0) + Number(d.amount || 0));
    for (const h of [effects.holding, effects.counterHolding]) if (h) holdingDelta.set(id(h.holdingId), (holdingDelta.get(id(h.holdingId)) || 0) + Number(h.quantityDelta || 0));
  }
  for (const a of accounts) {
    const fromLedger = roundMoney(accountDelta.get(id(a._id)) || 0);
    const unexplained = roundMoney(Number(a.balance || 0) - fromLedger);
    if (!sameMoney(unexplained, 0)) add({ check: 'balance_not_explained_by_ledger', severity: 'info', message: 'Parte del saldo que no sale de movimientos (saldo inicial o corrección directa).', ids: [id(a._id)], detail: { balance: a.balance, fromLedger, unexplained, currency: a.currency, tracedCorrections: (a.balanceCorrections || []).length } });
  }
  for (const h of holdings) {
    const fromLedger = roundQty(holdingDelta.get(id(h._id)) || 0);
    const corrected = roundQty((h.corrections || []).reduce((sum, c) => sum + (Number(c.quantityTo) - Number(c.quantityFrom)), 0));
    const unexplained = roundQty(Number(h.quantity || 0) - fromLedger - corrected);
    if (Math.abs(unexplained) > QUANTITY_TOLERANCE) add({ check: 'quantity_not_explained', severity: 'info', message: 'Cantidad que no sale de movimientos ni de correcciones trazadas (alta inicial o anterior a 3.D).', ids: [id(h._id)], detail: { quantity: h.quantity, fromLedger, corrected, unexplained } });
  }
  for (const a of accounts) if (Number(a.balance) < -0.005 && !a.archived) add({ check: 'negative_balance', severity: 'info', message: 'Cuenta con saldo negativo.', ids: [id(a._id)], detail: { balance: a.balance, currency: a.currency } });

  const summary: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) {
    summary[f.severity] += 1;
    f.basis = HISTORY_CHECKS.has(f.check) ? 'insufficient_history' : 'confirmed';
  }
  return {
    userId,
    generatedAt: new Date().toISOString(),
    readOnly: true,
    counts: { accounts: accounts.length, holdings: holdings.length, movements: movements.length, limitOrders: orders.length, receipts: receipts.length, plans: plans.length },
    findings,
    summary,
  };
}

export interface IndexPrecheck {
  index: string;
  collection: string;
  present: boolean;
  blockingDuplicates: { key: Record<string, unknown>; ids: string[] }[];
}

/** Antes de desplegar: ¿están los índices únicos de la etapa 03 y hay datos que impedirían crearlos? Solo lectura. */
export async function precheckIndexes(): Promise<IndexPrecheck[]> {
  const existing = async <T>(model: mongoose.Model<T>) => {
    try {
      return (await model.collection.indexes()).map((ix) => String(ix.name));
    } catch {
      return [] as string[];
    }
  };
  const dupes = async <T>(model: mongoose.Model<T>, match: Record<string, unknown>, keys: string[]) => {
    const group: Record<string, string> = {};
    for (const k of keys) group[k] = `$${k}`;
    const rows = await model.aggregate<{ _id: Record<string, unknown>; ids: unknown[]; n: number }>([
      { $match: match },
      { $group: { _id: group, ids: { $push: '$_id' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $limit: 200 },
    ]);
    return rows.map((row) => ({ key: row._id, ids: row.ids.map(String) }));
  };
  const [movementIx, orderIx, idemIx] = await Promise.all([existing(Movement), existing(LimitOrder), existing(IdempotencyRecord)]);
  return [
    { index: 'limit_order_unique', collection: 'pat_movements', present: movementIx.includes('limit_order_unique'), blockingDuplicates: await dupes(Movement, { limitOrderId: { $exists: true, $ne: null } }, ['limitOrderId']) },
    { index: 'open_order_account_unique', collection: 'pat_limit_orders', present: orderIx.includes('open_order_account_unique'), blockingDuplicates: await dupes(LimitOrder, { status: 'open' }, ['userId', 'accountId', 'asset', 'spendEur', 'limitPrice', 'limitCurrency']) },
    { index: 'user_key_unique', collection: 'pat_idempotency', present: idemIx.includes('user_key_unique'), blockingDuplicates: await dupes(IdempotencyRecord, {}, ['userId', 'key']) },
  ];
}
