/**
 * Etapa 03 — decisiones de 3.B a 3.D con MongoDB real en memoria: deshacer una ejecución de orden límite,
 * origen del dinero de los lotes (RF4/B030), correcciones de posición, borrado protegido y saldos no fiat.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { LimitOrder } = await import('../models/LimitOrder.js');
const { Quote } = await import('../models/Quote.js');
const { signToken } = await import('../middleware/auth.js');
const orders = await import('./limit-orders.js');
const ledger = await import('./ledger.js');

let server: Server;
let base = '';
let seq = 0;

async function call(token: string, method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function trader(cash = 1000) {
  seq += 1;
  const user = await User.create({ email: `d${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  const userId = String(user._id);
  const account = await Account.create({ userId, name: 'Exchange', platform: 'Prueba', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: cash });
  const holding = await Holding.create({ userId, accountId: account._id, name: 'Bitcoin', assetClass: 'crypto', currency: 'EUR', quantity: 0, quoteId: 'bitcoin', symbol: 'BTC', unitMarketValue: 50000 });
  return { userId, token: signToken(userId, user.email), accountId: String(account._id), holdingId: String(holding._id) };
}

const cashOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const heldOf = async (id: string) => (await Holding.findById(id).lean())!;

async function filledOrder(t: Awaited<ReturnType<typeof trader>>, spend = 100) {
  const placed = await orders.createLimitOrderOnce(t.userId, { asset: 'bitcoin', spendEur: spend, limitPrice: 50000, limitCurrency: 'EUR', holdingId: t.holdingId }, null);
  const id = String((placed.body.order as { _id: string })._id);
  assert.equal(await orders.executeLimitOrder(id, 50000, spend / 50000), 'filled');
  return id;
}

describe('etapa 03: decisiones de 3.B–3.D', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/limits', (await import('../routes/limits.js')).default);
    app.use('/api/holdings', (await import('../routes/holdings.js')).default);
    app.use('/api/accounts', (await import('../routes/accounts.js')).default);
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      console.error(err);
      res.status(500).json({ error: 'Error interno del servidor.' });
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => clearTestDatabase());
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  it('deshacer una ejecución: saldo y pieza vuelven, queda la traza, no se reactiva y repetir no hace nada más', async () => {
    const t = await trader();
    const id = await filledOrder(t);
    assert.equal(await cashOf(t.accountId), 900);
    const replies = await Promise.all(Array.from({ length: 3 }, () => call(t.token, 'POST', `/api/limits/${id}/undo`, undefined, 'deshacer-0123456789abcdef')));
    assert.ok(replies.every((reply) => reply.status === 200));
    const again = await call(t.token, 'POST', `/api/limits/${id}/undo`);
    assert.equal(again.status, 200);
    const order = (await LimitOrder.findById(id).lean())!;
    assert.equal(order.status, 'reverted');
    assert.ok(order.revertedAt);
    assert.equal((order.reversal as { amount: number }).amount, 100);
    assert.equal(await cashOf(t.accountId), 1000);
    assert.equal((await heldOf(t.holdingId)).quantity, 0);
    assert.equal(await Movement.countDocuments({ userId: t.userId }), 0);
    // El precio sigue tocando el límite: la orden no vuelve a esperar ni se ejecuta otra vez.
    await Quote.updateOne({ key: 'coingecko:bitcoin' }, { $set: { source: 'coingecko', externalId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', nativePrice: 40000, nativeCurrency: 'EUR', priceEur: 40000, changeLabel: '24 h', fetchedAt: new Date() } }, { upsert: true });
    await orders.checkLimitOrders(t.userId);
    assert.equal((await LimitOrder.findById(id).lean())!.status, 'reverted');
    assert.equal(await orders.executeLimitOrder(id, 50000, 0.002), 'skipped');
    assert.equal(await cashOf(t.accountId), 1000);
  });

  it('deshacer se rechaza si lo comprado ya se usó después, y el movimiento de la orden sigue sin poder borrarse', async () => {
    const t = await trader();
    const id = await filledOrder(t);
    const movementId = (await LimitOrder.findById(id).lean())!.movementId;
    await assert.rejects(() => ledger.deleteMovement(t.userId, movementId), (error: { code?: string }) => error.code === 'limit_order_movement');
    await ledger.createMovement(t.userId, { type: 'sell', date: '2026-11-21', amount: 80, currency: 'EUR', accountId: t.accountId, holdingId: t.holdingId, quantity: 0.0015, applyToBalances: true, confirmDuplicate: true });
    const refused = await call(t.token, 'POST', `/api/limits/${id}/undo`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'revert_blocked');
    assert.equal((await LimitOrder.findById(id).lean())!.status, 'filled');
    assert.equal(await cashOf(t.accountId), 980);
    assert.equal(await Movement.countDocuments({ userId: t.userId }), 2);
    // Una orden abierta o ajena no se deshace.
    const other = await trader();
    assert.equal((await call(other.token, 'POST', `/api/limits/${id}/undo`)).status, 404);
  });

  it('RF4: un lote histórico no toca el efectivo; con efectivo es una compra del libro; con dinero nuevo, aportación + compra', async () => {
    const t = await trader();
    const lot = (funding?: string) => ({ buy: { at: '2026-11-20T10:00', spentEur: 100, mode: 'manual', quantity: 0.002, ...(funding ? { funding } : {}) } });
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, lot())).status, 200);
    let held = await heldOf(t.holdingId);
    assert.equal(held.quantity, 0.002);
    assert.equal(held.buys.length, 1);
    assert.equal(await cashOf(t.accountId), 1000);
    assert.equal(await Movement.countDocuments({ userId: t.userId }), 0);
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, lot('cash'), 'lote-cash-0123456789abcdef')).status, 200);
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, lot('cash'), 'lote-cash-0123456789abcdef')).status, 200);
    held = await heldOf(t.holdingId);
    assert.equal(held.quantity, 0.004);
    assert.equal(held.buys.length, 1, 'la compra real no se duplica como lote fiscal');
    assert.equal(await cashOf(t.accountId), 900);
    assert.equal(await Movement.countDocuments({ userId: t.userId, type: 'buy' }), 1);
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, lot('new'))).status, 200);
    held = await heldOf(t.holdingId);
    assert.equal(held.quantity, 0.006);
    assert.equal(await cashOf(t.accountId), 900, 'el dinero nuevo entra y sale: el efectivo no cambia');
    assert.equal(await Movement.countDocuments({ userId: t.userId, type: 'deposit' }), 1);
    assert.equal(await Movement.countDocuments({ userId: t.userId, type: 'buy' }), 2);
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, lot('regalo'))).status, 400);
    // Alta de pieza comprada con efectivo: libro en la misma transacción.
    const created = await call(t.token, 'POST', '/api/holdings', { accountId: t.accountId, name: 'Ethereum', symbol: 'ETH', assetClass: 'crypto', currency: 'EUR', quantity: 0, ...lot('cash') });
    assert.equal(created.status, 201);
    const eth = (created.body.holding as { _id: string; quantity: number; buys: unknown[] });
    assert.equal(eth.quantity, 0.002);
    assert.equal(eth.buys.length, 0);
    assert.equal(await cashOf(t.accountId), 800);
  });

  it('correcciones a mano de cantidad y coste quedan como corrección, no como lote; borrar una pieza con historial se rechaza', async () => {
    const t = await trader();
    assert.equal((await call(t.token, 'PATCH', `/api/holdings/${t.holdingId}`, { quantity: 0.5, costBasis: 20000 })).status, 200);
    const held = await heldOf(t.holdingId);
    assert.equal(held.quantity, 0.5);
    assert.equal(held.buys.length, 0);
    assert.equal(held.corrections.length, 1);
    assert.equal(held.corrections[0].quantityFrom, 0);
    assert.equal(held.corrections[0].quantityTo, 0.5);
    await ledger.createMovement(t.userId, { type: 'sell', date: '2026-11-21', amount: 10, currency: 'EUR', accountId: t.accountId, holdingId: t.holdingId, quantity: 0.1, applyToBalances: true, confirmDuplicate: true });
    const refused = await call(t.token, 'DELETE', `/api/holdings/${t.holdingId}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'holding_in_use');
    assert.ok(await Holding.findById(t.holdingId));
    // Sin historial sí se puede borrar.
    const loose = await Holding.create({ userId: t.userId, accountId: t.accountId, name: 'Suelta', assetClass: 'other', currency: 'EUR', quantity: 1 });
    assert.equal((await call(t.token, 'DELETE', `/api/holdings/${String(loose._id)}`)).status, 200);
  });

  it('B030 (2): corregir el saldo de una cuenta no fiat deja traza (moneda, de/a, cambio) sin entrar en el libro', async () => {
    const t = await trader();
    const usdt = await Account.create({ userId: t.userId, name: 'USDT', platform: 'Prueba', kind: 'exchange', tracking: 'balance', currency: 'USDT', balance: 100, eurPerUnit: 0.92 });
    assert.equal((await call(t.token, 'PATCH', `/api/accounts/${String(usdt._id)}`, { balance: 90 })).status, 200);
    const after = (await Account.findById(usdt._id).lean())!;
    assert.equal(after.balance, 90);
    assert.equal(after.balanceCorrections.length, 1);
    assert.equal(after.balanceCorrections[0].from, 100);
    assert.equal(after.balanceCorrections[0].to, 90);
    assert.equal(after.balanceCorrections[0].currency, 'USDT');
    assert.equal(after.balanceCorrections[0].eurPerUnit, 0.92);
    assert.equal(await Movement.countDocuments({ userId: t.userId }), 0);
  });
});
