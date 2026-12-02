/** B028 / 3.I: propuestas de reparación (ensayo y aplicación segura en la base de pruebas). MongoDB real en memoria. */
import { after, before, describe, it } from 'node:test';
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
const { Plan } = await import('../models/Plan.js');
const { proposeRepairs, applySafeRepairs } = await import('./repairs.js');
const { reconcileUser } = await import('./reconciliation.js');

const oid = () => new mongoose.Types.ObjectId();
async function snapshot() {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections().toArray()).map((c) => c.name).filter((name) => name !== 'pat_idempotency').sort();
  const parts: string[] = [];
  for (const name of names) parts.push(`${name}:${JSON.stringify(await db.collection(name).find({}).sort({ _id: 1 }).toArray())}`);
  return parts.join('\n');
}

describe('B028: diagnóstico y reparación con ensayo', () => {
  let userId = '';
  const ids: Record<string, string> = {};
  before(async () => {
    await clearTestDatabase();
    await Promise.all([Movement.syncIndexes(), LimitOrder.syncIndexes()]);
    const user = await User.create({ email: 'repara@balance.test', passwordHash: 'x', name: 'Repara' });
    userId = String(user._id);
    const uid = user._id;
    const account = await Account.create({ userId, name: 'Exchange', platform: 'P', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: 500 });
    const btc = await Holding.create({ userId, accountId: account._id, name: 'Bitcoin', assetClass: 'crypto', currency: 'EUR', quantity: 0.01 });
    const base = { userId: uid, date: '2026-11-20', currency: 'EUR', accountId: account._id, applyToBalances: true, effects: { applied: true, accountDeltas: [] } };
    const filledBuy = await Movement.collection.insertOne({ ...base, type: 'buy', amount: 100, holdingId: btc._id, quantity: 0.002 });
    ids.filledBuy = String(filledBuy.insertedId);
    const order = { userId: uid, asset: 'bitcoin', spendEur: 100, limitPrice: 50000, limitCurrency: 'EUR', accountId: account._id, holdingId: btc._id };
    ids.fillingWithBuy = String((await LimitOrder.collection.insertOne({ ...order, status: 'filling', movementId: ids.filledBuy })).insertedId);
    ids.fillingAlone = String((await LimitOrder.collection.insertOne({ ...order, spendEur: 70, status: 'filling', movementId: '' })).insertedId);
    const candidate = await Movement.collection.insertOne({ ...base, type: 'buy', amount: 250, holdingId: btc._id, quantity: 0.005 });
    ids.candidate = String(candidate.insertedId);
    ids.filledAlone = String((await LimitOrder.collection.insertOne({ ...order, spendEur: 250, status: 'filled', movementId: '' })).insertedId);
    ids.orphanOrderMove = String((await Movement.collection.insertOne({ ...base, type: 'buy', amount: 30, holdingId: btc._id, quantity: 0.0006, limitOrderId: oid() })).insertedId);
    ids.orphanReceiptMove = String((await Movement.collection.insertOne({ ...base, type: 'expense', amount: 12, receiptId: oid() })).insertedId);
    ids.receipt = String((await Receipt.collection.insertOne({ userId: uid, accountId: account._id, image: 'data:image/jpeg;base64,AA==', imageHash: 'h', date: '2026-11-20', lines: [{ name: 'Pan', amount: 2, movementId: oid() }, { name: 'Leche', amount: 1, movementId: new mongoose.Types.ObjectId(ids.orphanReceiptMove) }] })).insertedId);
    const trip = await Plan.create({ userId, name: 'Viaje', kind: 'gastos', joinCode: 'codigorepara1', startDate: '2026-11-01', targetDate: '2026-11-01', targetAmount: 0, monthlySavings: 0, openingBalance: 0, members: [{ userId, name: 'Repara', color: '#111111' }], tripExpenses: [{ name: 'Cena', amount: 40, date: '2026-11-20', paidBy: uid, charge: 'done', chargeAccountId: account._id, chargeMovementId: String(oid()) }] });
    ids.trip = String(trip._id);
  });
  after(async () => stopTestDatabase());

  it('el diagnóstico distingue lo confirmado de lo histórico sin información suficiente', async () => {
    const report = await reconcileUser(userId);
    const basis = (check: string) => report.findings.find((finding) => finding.check === check)?.basis;
    assert.equal(basis('trip_charge_missing'), 'confirmed');
    assert.equal(basis('filled_order_without_movement'), 'confirmed');
    assert.equal(basis('legacy_filling_order'), 'insufficient_history');
    assert.equal(basis('quantity_not_explained'), 'insufficient_history');
  });

  it('el ensayo propone sin escribir nada, y nunca un movimiento nuevo', async () => {
    const before = await snapshot();
    const proposals = await proposeRepairs(userId);
    assert.equal(await snapshot(), before, 'ensayo: la base no cambia');
    const byCheck = (check: string) => proposals.filter((proposal) => proposal.check === check);
    assert.equal(byCheck('legacy_filling_order').find((p) => p.ids.includes(ids.fillingWithBuy))?.confidence, 'safe');
    assert.equal(byCheck('legacy_filling_order').find((p) => p.ids.includes(ids.fillingAlone))?.confidence, 'review', 'sin compra suya: no se inventa');
    const filled = byCheck('filled_order_without_movement')[0];
    assert.equal(filled.confidence, 'review', 'encajar por importe no es una prueba: lo confirma el propietario');
    assert.ok(filled.ids.includes(ids.candidate));
    for (const check of ['movement_orphan_limit_order', 'movement_missing_receipt', 'receipt_line_without_movement', 'trip_charge_missing']) assert.equal(byCheck(check)[0]?.confidence, 'safe', check);
    for (const proposal of proposals) for (const step of proposal.action || []) assert.ok(!('$push' in step.update) || step.collection !== 'pat_movements');
  });

  it('aplicar (solo en la base de pruebas) cambia lo seguro, deja lo dudoso y no crea ni borra documentos', async () => {
    const counts = async () => [await Movement.countDocuments({}), await LimitOrder.countDocuments({}), await Receipt.countDocuments({}), await Plan.countDocuments({})].join(',');
    const before = await counts();
    const applied = await applySafeRepairs(await proposeRepairs(userId));
    assert.ok(applied.every((row) => row.modified > 0), JSON.stringify(applied));
    assert.equal(await counts(), before);
    const fixedOrder = (await LimitOrder.findById(ids.fillingWithBuy).lean())!;
    assert.equal(fixedOrder.status, 'filled');
    assert.equal(String((await Movement.findById(ids.filledBuy).lean())!.limitOrderId), ids.fillingWithBuy);
    assert.equal((await LimitOrder.findById(ids.fillingAlone).lean())!.status, 'filling', 'lo dudoso no se toca');
    assert.equal((await LimitOrder.findById(ids.filledAlone).lean())!.movementId, '');
    assert.equal((await Movement.findById(ids.orphanOrderMove).lean())!.limitOrderId, undefined);
    assert.equal((await Movement.findById(ids.orphanReceiptMove).lean())!.receiptId, undefined);
    assert.equal((await Receipt.findById(ids.receipt).lean())!.lines.length, 1, 'la foto y la línea viva se conservan');
    assert.equal(((await Plan.findById(ids.trip).lean())!.tripExpenses[0] as { charge?: string }).charge, 'none');
    const again = await proposeRepairs(userId);
    assert.equal(again.filter((proposal) => proposal.confidence === 'safe').length, 0, 'aplicar es idempotente');
    assert.equal((await applySafeRepairs(again)).length, 0);
  });
});
