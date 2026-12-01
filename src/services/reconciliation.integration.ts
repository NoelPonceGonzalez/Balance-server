/** 3.I: el informe de reconciliación detecta lo que debe y no escribe nada. MongoDB real en memoria. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const mongoose = (await import('mongoose')).default;
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { LimitOrder } = await import('../models/LimitOrder.js');
const { Receipt } = await import('../models/Receipt.js');
const { IdempotencyRecord } = await import('../models/IdempotencyRecord.js');
const ledger = await import('./ledger.js');
const { reconcileUser, precheckIndexes } = await import('./reconciliation.js');

const oid = () => new mongoose.Types.ObjectId();
async function fingerprintDb() {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort();
  const parts: string[] = [];
  for (const name of names) parts.push(`${name}:${JSON.stringify(await db.collection(name).find({}).sort({ _id: 1 }).toArray())}`);
  return parts.join('\n');
}
const checks = (report: { findings: { check: string }[] }) => new Set(report.findings.map((f) => f.check));

describe('3.I: reconciliación', () => {
  before(async () => {
    await clearTestDatabase();
    await Promise.all([Movement.syncIndexes(), LimitOrder.syncIndexes(), IdempotencyRecord.syncIndexes()]);
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Account.deleteMany({}), Holding.deleteMany({}), Movement.deleteMany({}), LimitOrder.deleteMany({}), Receipt.deleteMany({})]);
  });
  after(async () => stopTestDatabase());

  it('libro limpio: sin errores ni avisos; la apertura del saldo aparece como informativa', async () => {
    const user = await User.create({ email: 'limpio@balance.test', passwordHash: 'x', name: 'Limpio' });
    const userId = String(user._id);
    const bank = await Account.create({ userId, name: 'Banco', platform: 'P', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 100 });
    await ledger.createMovement(userId, { type: 'expense', date: '2026-11-30', amount: 10, currency: 'EUR', accountId: String(bank._id), description: 'Pan', applyToBalances: true });
    const report = await reconcileUser(userId);
    assert.equal(report.summary.error, 0);
    assert.equal(report.summary.warning, 0);
    const opening = report.findings.find((f) => f.check === 'balance_not_explained_by_ledger');
    assert.equal(opening?.detail?.unexplained, 100, 'saldo 90 = apertura 100 − gasto 10');
  });

  it('detecta orden ejecutada sin movimiento, estado heredado, huérfanos y tiques rotos, sin escribir nada', async () => {
    const user = await User.create({ email: 'roto@balance.test', passwordHash: 'x', name: 'Roto' });
    const userId = String(user._id);
    const bank = await Account.create({ userId, name: 'Banco', platform: 'P', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 50 });
    const holding = await Holding.create({ userId, accountId: bank._id, name: 'BTC', assetClass: 'crypto', currency: 'EUR', quantity: 0.1 });
    const base = { userId: bank.userId, asset: 'bitcoin', spendEur: 20, limitPrice: 50000, limitCurrency: 'EUR', accountId: bank._id, holdingId: holding._id };
    const filled = await LimitOrder.create({ ...base, status: 'filled' });
    const filling = await LimitOrder.create({ ...base, status: 'filling', spendEur: 30 });
    await Movement.collection.insertOne({ userId: bank.userId, type: 'expense', date: '2026-11-30', amount: 5, currency: 'EUR', accountId: oid(), effects: { applied: true, accountDeltas: [] } });
    await Movement.collection.insertOne({ userId: bank.userId, type: 'expense', date: '2026-11-30', amount: 6, currency: 'EUR', accountId: bank._id, receiptId: oid(), effects: { applied: true, accountDeltas: [] } });
    await Receipt.collection.insertOne({ userId: bank.userId, accountId: bank._id, image: '', imageHash: 'h', date: '2026-11-30', lines: [{ name: 'x', amount: 1, movementId: oid() }] });

    const before = await fingerprintDb();
    const report = await reconcileUser(userId);
    assert.equal(await fingerprintDb(), before, 'el informe no modifica la base');
    const found = checks(report);
    for (const check of ['filled_order_without_movement', 'legacy_filling_order', 'movement_missing_account', 'movement_missing_receipt', 'receipt_line_without_movement']) {
      assert.ok(found.has(check), `falta ${check}: ${[...found].join(', ')}`);
    }
    assert.ok(report.findings.find((f) => f.check === 'filled_order_without_movement')!.ids.includes(String(filled._id)));
    assert.ok(report.findings.find((f) => f.check === 'legacy_filling_order')!.ids.includes(String(filling._id)));
    assert.ok(report.summary.error >= 1);
  });

  it('precomprobación de índices: presentes y sin datos que los impidan; detecta grupos que bloquearían uno', async () => {
    const clean = await precheckIndexes();
    assert.deepEqual(clean.map((ix) => [ix.index, ix.present, ix.blockingDuplicates.length]), [
      ['limit_order_unique', true, 0],
      ['open_order_account_unique', true, 0],
      ['user_key_unique', true, 0],
    ]);
    // Simula una base antigua sin el índice y con dos órdenes abiertas iguales (solo en la base de pruebas).
    await LimitOrder.collection.dropIndex('open_order_account_unique');
    const userId = oid();
    const twin = { userId, asset: 'bitcoin', spendEur: 20, limitPrice: 50000, limitCurrency: 'EUR', accountId: oid(), holdingId: oid(), status: 'open' };
    await LimitOrder.collection.insertMany([{ ...twin }, { ...twin }]);
    const legacy = await precheckIndexes();
    const order = legacy.find((ix) => ix.index === 'open_order_account_unique')!;
    assert.equal(order.present, false);
    assert.equal(order.blockingDuplicates.length, 1);
    assert.equal(order.blockingDuplicates[0].ids.length, 2);
    await LimitOrder.deleteMany({});
    await LimitOrder.syncIndexes();
  });
});
