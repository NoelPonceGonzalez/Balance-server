/**
 * Integridad de órdenes límite (RF1, B019) con MongoDB real en memoria (replica set, transacciones reales).
 * Comprueba en cada caso orden, movimiento del libro, saldo y posición. Nunca usa producción: base patrimonio_test.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

const uri = await startTestDatabase();
const mongoose = (await import('mongoose')).default;
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { LimitOrder } = await import('../models/LimitOrder.js');
const { Quote } = await import('../models/Quote.js');
const { Notification } = await import('../models/Notification.js');
const orders = await import('./limit-orders.js');
const { requestFingerprint } = await import('../domain/idempotency.js');

let seq = 0;

async function trader(cash = 1000) {
  seq += 1;
  const user = await User.create({ email: `t${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  const userId = String(user._id);
  const account = await Account.create({ userId, name: 'Exchange', platform: 'Prueba', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: cash });
  const holding = await Holding.create({ userId, accountId: account._id, name: 'Bitcoin', assetClass: 'crypto', currency: 'EUR', quantity: 0, quoteId: 'bitcoin', symbol: 'BTC' });
  return { userId, accountId: String(account._id), holdingId: String(holding._id) };
}

type Trader = Awaited<ReturnType<typeof trader>>;

function draft(t: Trader, spendEur: number, limitPrice = 50000) {
  return { asset: 'bitcoin' as const, spendEur, limitPrice, limitCurrency: 'EUR' as const, holdingId: t.holdingId };
}

async function place(t: Trader, spendEur: number, limitPrice = 50000) {
  const outcome = await orders.createLimitOrderOnce(t.userId, draft(t, spendEur, limitPrice), null);
  return String((outcome.body.order as { _id: string })._id);
}

/** Cotización fresca de Bitcoin en euros (lo que el ciclo de mercado deja en pat_quotes). */
async function market(priceEur: number) {
  await Quote.updateOne(
    { key: 'coingecko:bitcoin' },
    { $set: { source: 'coingecko', externalId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', nativePrice: priceEur, nativeCurrency: 'EUR', priceEur, changeLabel: '24 h', fetchedAt: new Date() } },
    { upsert: true },
  );
}

async function books(t: Trader) {
  const account = await Account.findById(t.accountId).lean();
  const holding = await Holding.findById(t.holdingId).lean();
  const movements = await Movement.find({ userId: t.userId }).lean();
  return { balance: account!.balance, quantity: holding!.quantity, costBasis: holding!.costBasis ?? null, movements };
}

const statusOf = async (id: string) => (await LimitOrder.findById(id).lean())!.status;
const key = (label: string) => `orden-${label}-0123456789abcdef`;

/** Otra cuenta (otro exchange) del mismo usuario, con su propio Bitcoin. */
async function secondAccount(t: Trader, cash = 1000): Promise<Trader> {
  const account = await Account.create({ userId: t.userId, name: 'Otro exchange', platform: 'Prueba 2', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: cash });
  const holding = await Holding.create({ userId: t.userId, accountId: account._id, name: 'Bitcoin', assetClass: 'crypto', currency: 'EUR', quantity: 0, quoteId: 'bitcoin', symbol: 'BTC' });
  return { userId: t.userId, accountId: String(account._id), holdingId: String(holding._id) };
}

const isConflict = (error: { status?: number; message?: string }) => error.status === 409 && /ya está en espera/.test(error.message || '');

// Va primero: la retirada del índice antiguo ocurre una vez por proceso, al primer uso.
describe('órdenes límite: duplicados por cuenta de origen (D084)', () => {
  before(async () => clearTestDatabase());
  beforeEach(async () => clearTestDatabase());

  it('migración: con el índice antiguo (sin cuenta) presente, se crea el nuevo, se retira el antiguo y conviven cuentas distintas', async () => {
    await LimitOrder.collection.createIndex(
      { userId: 1, asset: 1, spendEur: 1, limitPrice: 1, limitCurrency: 1 },
      { unique: true, name: 'open_order_unique', partialFilterExpression: { status: 'open' } },
    );
    const t = await trader();
    const other = await secondAccount(t);
    await place(t, 100);
    await place(other, 100);
    const indexes = await LimitOrder.collection.indexes();
    assert.ok(indexes.some((index) => index.name === 'open_order_account_unique' && index.unique === true));
    assert.ok(!indexes.some((index) => index.name === 'open_order_unique'));
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 2);
  });

  it('órdenes idénticas en cuentas distintas conviven y cada una se ejecuta contra su cuenta', async () => {
    const t = await trader();
    const other = await secondAccount(t);
    const first = await place(t, 100);
    const second = await place(other, 100);
    await market(49000);
    await orders.checkLimitOrders(t.userId);
    for (const [who, id] of [[t, first], [other, second]] as const) {
      const order = await LimitOrder.findById(id).lean();
      assert.equal(order!.status, 'filled');
      assert.equal(String(order!.accountId), who.accountId);
      const movement = await Movement.findById(order!.movementId).lean();
      assert.equal(String(movement!.accountId), who.accountId);
      assert.equal(String(movement!.limitOrderId), id);
      assert.equal((await Account.findById(who.accountId).lean())!.balance, 900);
      assert.equal((await Holding.findById(who.holdingId).lean())!.quantity, 0.002);
    }
    assert.equal(await Movement.countDocuments({ userId: t.userId }), 2);
  });

  it('en la misma cuenta, una orden igual abierta sigue rechazándose; tras cancelarla se puede volver a crear', async () => {
    const t = await trader();
    const id = await place(t, 100);
    await assert.rejects(() => orders.createLimitOrderOnce(t.userId, draft(t, 100), null), isConflict);
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 1);
    // Distinta en importe o en precio: otra orden, como siempre.
    await place(t, 100, 49000);
    await place(t, 150);
    await orders.cancelLimitOrder(t.userId, id);
    await place(t, 100);
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 3);
  });

  it('altas simultáneas en dos cuentas: exactamente una por cuenta, el resto 409', async () => {
    const t = await trader();
    const other = await secondAccount(t);
    const results = await Promise.allSettled([
      ...Array.from({ length: 6 }, () => orders.createLimitOrderOnce(t.userId, draft(t, 100), null)),
      ...Array.from({ length: 6 }, () => orders.createLimitOrderOnce(other.userId, draft(other, 100), null)),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2);
    for (const result of results) if (result.status === 'rejected') assert.ok(isConflict(result.reason));
    assert.equal(await LimitOrder.countDocuments({ accountId: t.accountId, status: 'open' }), 1);
    assert.equal(await LimitOrder.countDocuments({ accountId: other.accountId, status: 'open' }), 1);
  });

  it('aislamiento: órdenes idénticas de dos usuarios conviven; nadie crea ni cancela en la cuenta de otro', async () => {
    const ana = await trader();
    const luis = await trader();
    const anaOrder = await place(ana, 100);
    await place(luis, 100);
    await assert.rejects(() => orders.createLimitOrderOnce(luis.userId, draft(ana, 100), null), (error: { status?: number }) => error.status === 404);
    await assert.rejects(() => orders.cancelLimitOrder(luis.userId, anaOrder), (error: { status?: number }) => error.status === 404);
    assert.equal(await LimitOrder.countDocuments({ userId: ana.userId, status: 'open' }), 1);
    assert.equal(await LimitOrder.countDocuments({ userId: luis.userId, status: 'open' }), 1);
    assert.equal(await statusOf(anaOrder), 'open');
  });
});

describe('órdenes límite: ejecución única y atómica (RF1, B019)', () => {
  before(async () => clearTestDatabase());
  beforeEach(async () => clearTestDatabase());
  after(async () => stopTestDatabase());

  it('1. ejecución normal: un movimiento ligado a la orden; saldo, posición y estado coherentes', async () => {
    const t = await trader();
    const id = await place(t, 100);
    await market(49000);
    await orders.checkLimitOrders(t.userId);
    const order = await LimitOrder.findById(id).lean();
    assert.equal(order!.status, 'filled');
    const state = await books(t);
    assert.equal(state.movements.length, 1);
    const [movement] = state.movements;
    assert.equal(String(movement._id), order!.movementId);
    assert.equal(String(movement.limitOrderId), id);
    assert.equal(movement.source, 'limit');
    assert.equal(movement.type, 'buy');
    assert.equal(movement.amount, 100);
    assert.equal(state.balance, 900);
    assert.equal(state.quantity, 0.002);
    assert.equal(state.costBasis, 100);
    assert.equal(order!.quantity, 0.002);
    assert.equal(await Notification.countDocuments({ userId: t.userId, title: 'Orden límite ejecutada' }), 1);
  });

  it('2. reintentar la misma orden (otro pase del worker o llamada directa) no la ejecuta otra vez', async () => {
    const t = await trader();
    const id = await place(t, 100);
    await market(49000);
    for (let pass = 0; pass < 4; pass += 1) await orders.checkLimitOrders(t.userId);
    assert.equal(await orders.executeLimitOrder(id, 50000, 0.002), 'skipped');
    const state = await books(t);
    assert.equal(state.movements.length, 1);
    assert.equal(state.balance, 900);
    assert.equal(state.quantity, 0.002);
    assert.equal(await Notification.countDocuments({ userId: t.userId }), 1);
  });

  it('3. dos órdenes legítimas con el mismo activo y precio tienen cada una su compra (RF1)', async () => {
    const t = await trader();
    // Misma descripción («Orden límite Bitcoin a 50.000 €») y misma posición: antes la segunda reutilizaba la primera compra.
    const first = await place(t, 100);
    const second = await place(t, 200);
    await market(49000);
    await orders.checkLimitOrders(t.userId);
    // Una tercera idéntica a la primera, creada cuando la primera ya no está abierta: es otra orden.
    const third = await place(t, 100);
    await orders.checkLimitOrders(t.userId);
    const state = await books(t);
    assert.equal(state.movements.length, 3);
    for (const id of [first, second, third]) {
      const order = await LimitOrder.findById(id).lean();
      assert.equal(order!.status, 'filled');
      const movement = state.movements.find((row) => String(row._id) === order!.movementId);
      assert.ok(movement, 'cada orden apunta a su propio movimiento');
      assert.equal(String(movement!.limitOrderId), id);
      assert.equal(movement!.amount, order!.spendEur);
    }
    assert.equal(new Set(state.movements.map((row) => String(row.limitOrderId))).size, 3);
    assert.equal(state.balance, 600);
    assert.equal(state.quantity, 0.008);
    assert.equal(state.costBasis, 400);
  });

  it('4. dos workers (y una llamada directa) a la vez ejecutan la orden una sola vez', async () => {
    const t = await trader();
    const id = await place(t, 100);
    await market(49000);
    const results = await Promise.allSettled([
      orders.checkLimitOrders(),
      orders.checkLimitOrders(),
      orders.checkLimitOrders(t.userId),
      orders.executeLimitOrder(id, 50000, 0.002),
      orders.executeLimitOrder(id, 50000, 0.002),
    ]);
    assert.ok(results.every((result) => result.status === 'fulfilled'));
    const direct = results.slice(3).map((result) => (result as PromiseFulfilledResult<string>).value);
    assert.ok(direct.filter((value) => value === 'filled').length <= 1);
    const state = await books(t);
    assert.equal(state.movements.length, 1);
    assert.equal(await statusOf(id), 'filled');
    assert.equal(state.balance, 900);
    assert.equal(state.quantity, 0.002);
    assert.equal(await Notification.countDocuments({ userId: t.userId }), 1);
  });

  it('5. un fallo dentro de la transacción no deja orden ejecutada sin movimiento ni movimiento sin orden', async () => {
    const t = await trader();
    const id = await place(t, 100);
    // a) Falla después de apuntar la compra y mover saldo y posición, antes de cerrar la orden.
    await assert.rejects(
      () => orders.executeLimitOrder(id, 50000, 0.002, { afterMovement: async () => { throw new Error('caída a mitad'); } }),
      /caída a mitad/,
    );
    let state = await books(t);
    assert.equal(await statusOf(id), 'open');
    assert.equal(state.movements.length, 0);
    assert.equal(state.balance, 1000);
    assert.equal(state.quantity, 0);
    // b) Falla en el libro (cuenta archivada) después de reclamar la orden.
    await Account.updateOne({ _id: t.accountId }, { $set: { archived: true } });
    await assert.rejects(() => orders.executeLimitOrder(id, 50000, 0.002));
    assert.equal(await statusOf(id), 'open');
    assert.equal((await books(t)).movements.length, 0);
    // Recuperación: con la cuenta otra vez activa se ejecuta una vez.
    await Account.updateOne({ _id: t.accountId }, { $set: { archived: false } });
    assert.equal(await orders.executeLimitOrder(id, 50000, 0.002), 'filled');
    state = await books(t);
    assert.equal(state.movements.length, 1);
    assert.equal(state.balance, 900);
    assert.equal(state.quantity, 0.002);
  });

  it('6. tras un reinicio no hay segunda ejecución; una caída antes de confirmar se ejecuta una sola vez', async () => {
    const t = await trader();
    const done = await place(t, 100);
    const pending = await place(t, 200);
    await market(49000);
    await orders.executeLimitOrder(done, 50000, 0.002);
    await assert.rejects(() => orders.executeLimitOrder(pending, 50000, 0.004, { afterMovement: async () => { throw new Error('el proceso se cae'); } }));
    // Reinicio: se cierra la conexión y se abre otra (no hay estado en memoria que dependa del proceso).
    await mongoose.disconnect();
    await mongoose.connect(uri, { dbName: 'patrimonio_test' });
    for (let pass = 0; pass < 3; pass += 1) await orders.checkLimitOrders();
    const state = await books(t);
    assert.equal(await statusOf(done), 'filled');
    assert.equal(await statusOf(pending), 'filled');
    assert.equal(state.movements.length, 2);
    assert.equal(state.balance, 700);
    assert.equal(state.quantity, 0.006);
  });

  it('7. cancelar varias veces da siempre la orden cancelada; después no se ejecuta', async () => {
    const t = await trader();
    const id = await place(t, 100);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const order = await orders.cancelLimitOrder(t.userId, id);
      assert.equal(order.status, 'cancelled');
    }
    await market(49000);
    await orders.checkLimitOrders(t.userId);
    assert.equal(await orders.executeLimitOrder(id, 50000, 0.002), 'skipped');
    const state = await books(t);
    assert.equal(await statusOf(id), 'cancelled');
    assert.equal(state.movements.length, 0);
    assert.equal(state.balance, 1000);
    assert.equal(state.quantity, 0);
  });

  it('8. cancelación a la vez que la ejecución: o se ejecuta (y cancelar dice que ya se ejecutó) o se cancela sin compra', async () => {
    const t = await trader(100000);
    let filled = 0;
    let cancelled = 0;
    for (let round = 0; round < 12; round += 1) {
      const id = await place(t, 10 + round);
      const slow = round % 2 === 0 ? { afterMovement: () => new Promise<void>((resolve) => setTimeout(resolve, 40)) } : {};
      const [execution, cancel] = await Promise.allSettled([
        orders.executeLimitOrder(id, 50000, (10 + round) / 50000, slow),
        new Promise((resolve) => setTimeout(resolve, round % 3)).then(() => orders.cancelLimitOrder(t.userId, id)),
      ]);
      assert.equal(execution.status, 'fulfilled');
      const status = await statusOf(id);
      const linked = await Movement.countDocuments({ limitOrderId: id });
      if (status === 'filled') {
        filled += 1;
        assert.equal((execution as PromiseFulfilledResult<string>).value, 'filled');
        assert.equal(cancel.status, 'rejected');
        assert.equal((cancel as PromiseRejectedResult).reason.status, 409);
        assert.equal(linked, 1);
      } else {
        cancelled += 1;
        assert.equal(status, 'cancelled');
        assert.equal((execution as PromiseFulfilledResult<string>).value, 'skipped');
        assert.equal(cancel.status, 'fulfilled');
        assert.equal(linked, 0);
      }
    }
    const state = await books(t);
    const spent = state.movements.reduce((sum, row) => sum + row.amount, 0);
    assert.equal(state.movements.length, filled);
    assert.equal(Math.round((100000 - spent) * 100) / 100, state.balance);
    assert.equal(filled + cancelled, 12);
  });

  it('9. altas simultáneas: la regla «ya está en espera» se cumple sin carreras; con la misma clave, una sola orden', async () => {
    const t = await trader();
    const same = await Promise.allSettled(Array.from({ length: 6 }, () => orders.createLimitOrderOnce(t.userId, draft(t, 100), null)));
    assert.equal(same.filter((result) => result.status === 'fulfilled').length, 1);
    for (const result of same.filter((item) => item.status === 'rejected')) {
      assert.equal((result as PromiseRejectedResult).reason.status, 409);
    }
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 1);
    // Con la misma clave de idempotencia (reintentos de un mismo envío): todas reciben la misma orden.
    const body = draft(t, 300);
    const idem = { key: key('simultanea'), scope: 'POST /api/limits', requestHash: requestFingerprint('POST /api/limits', body) };
    const keyed = await Promise.all(Array.from({ length: 5 }, () => orders.createLimitOrderOnce(t.userId, body, idem)));
    assert.equal(new Set(keyed.map((outcome) => String((outcome.body.order as { _id: string })._id))).size, 1);
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 2);
    // Distintas en importe: dos órdenes, como siempre.
    await place(t, 101);
    assert.equal(await LimitOrder.countDocuments({ userId: t.userId, status: 'open' }), 3);
  });

  it('10. aislamiento: órdenes idénticas de dos usuarios son independientes y nadie toca las de otro', async () => {
    const ana = await trader();
    const luis = await trader();
    const anaOrder = await place(ana, 100);
    const luisOrder = await place(luis, 100);
    await assert.rejects(() => orders.cancelLimitOrder(luis.userId, anaOrder), (error: { status?: number }) => error.status === 404);
    await assert.rejects(() => orders.createLimitOrderOnce(luis.userId, draft(ana, 50), null), (error: { status?: number }) => error.status === 404);
    await market(49000);
    await orders.checkLimitOrders();
    for (const [who, id] of [[ana, anaOrder], [luis, luisOrder]] as const) {
      const state = await books(who);
      assert.equal(await statusOf(id), 'filled');
      assert.equal(state.movements.length, 1);
      assert.equal(String(state.movements[0].limitOrderId), id);
      assert.equal(state.balance, 900);
      assert.equal(state.quantity, 0.002);
    }
  });

  it('11. una orden en `filling` heredada del código anterior no se reabre ni se ejecuta sola', async () => {
    const t = await trader();
    const legacy = await LimitOrder.create({ userId: t.userId, asset: 'bitcoin', spendEur: 100, limitPrice: 50000, limitCurrency: 'EUR', accountId: t.accountId, holdingId: t.holdingId, status: 'filling', movementId: '' });
    await market(49000);
    await orders.checkLimitOrders();
    assert.equal(await statusOf(String(legacy._id)), 'filling');
    const state = await books(t);
    assert.equal(state.movements.length, 0);
    assert.equal(state.balance, 1000);
  });

  it('el libro no admite dos movimientos de la misma orden (índice único parcial)', async () => {
    const t = await trader();
    const id = await place(t, 100);
    await orders.executeLimitOrder(id, 50000, 0.002);
    const original = await Movement.findOne({ limitOrderId: id }).lean();
    await assert.rejects(() => Movement.create({ ...original, _id: undefined, createdAt: undefined, updatedAt: undefined }), (error: { code?: number }) => error.code === 11000);
    // Los movimientos manuales (sin orden) siguen sin restricción.
    await Movement.create({ userId: t.userId, type: 'expense', date: '2026-11-20', amount: 1, currency: 'EUR', accountId: t.accountId });
    await Movement.create({ userId: t.userId, type: 'expense', date: '2026-11-20', amount: 1, currency: 'EUR', accountId: t.accountId });
    const indexes = await LimitOrder.collection.indexes();
    assert.ok(indexes.some((index) => index.name === 'open_order_account_unique' && index.unique === true));
    assert.ok(!indexes.some((index) => index.name === 'open_order_unique'));
  });
});
