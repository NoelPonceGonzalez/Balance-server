/** RF2 (3.E): importación de una captura de cartera, atómica e idempotente, con MongoDB real en memoria. */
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
const { signToken } = await import('../middleware/auth.js');
const { externalFlowSign } = await import('../domain/finance.js');
const imports = await import('./wallet-import.js');

let server: Server;
let base = '';
let seq = 0;

async function send(token: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}/api/wallets/import`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function person() {
  seq += 1;
  const user = await User.create({ email: `i${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}
async function exchange(userId: string, balance: number) {
  return String((await Account.create({ userId, name: 'Exchange', platform: 'Prueba', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance }))._id);
}
async function coin(userId: string, accountId: string, name: string, quantity: number, costBasis: number | null = null) {
  return String((await Holding.create({ userId, accountId, name, symbol: name.slice(0, 3).toUpperCase(), assetClass: 'crypto', currency: 'EUR', quantity, costBasis, unitMarketValue: 1000 }))._id);
}
const cashOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const qtyOf = async (id: string) => (await Holding.findById(id).lean())!.quantity;
const contributions = async (userId: string) => (await Movement.find({ userId }).lean()).reduce((sum, row) => sum + externalFlowSign(row.type) * row.amount, 0);
const key = (label: string) => `importa-${label}-0123456789abcdef`;

describe('RF2: importación de carteras', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/wallets', (await import('../routes/wallets.js')).default);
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

  it('importación completa en una cuenta nueva: patrimonio existente, no dinero nuevo; reintentos sin duplicar', async () => {
    const { userId, token } = await person();
    const body = { account: { new: { name: 'Binance', kind: 'exchange' } }, cash: 500, lines: [{ new: { name: 'Bitcoin', symbol: 'BTC' }, quantity: 0.01, unitMarketValue: 50000, change: 'existing' }] };
    const first = await send(token, body, key('nueva'));
    const again = await Promise.all(Array.from({ length: 3 }, () => send(token, body, key('nueva'))));
    assert.equal(first.status, 201);
    assert.ok(again.every((reply) => reply.status === 201 && reply.body.accountId === first.body.accountId));
    assert.equal(await Account.countDocuments({ userId }), 1);
    assert.equal(await Holding.countDocuments({ userId }), 1);
    assert.equal(await cashOf(String(first.body.accountId)), 500);
    assert.equal(await Movement.countDocuments({ userId }), 0);
    assert.equal(await contributions(userId), 0);
  });

  it('sobre una cartera existente: compra con su efectivo; la misma captura repetida no cambia nada; una posterior aplica la diferencia', async () => {
    const { userId, token } = await person();
    const ex = await exchange(userId, 1000);
    const btc = await coin(userId, ex, 'Bitcoin', 0.01, 400);
    const capture = { account: { id: ex }, cash: 750, lines: [{ holdingId: btc, quantity: 0.015, change: 'buy', spentEur: 250, funding: 'cash' }] };
    assert.equal((await send(token, capture, key('c1'))).status, 201);
    assert.equal(await qtyOf(btc), 0.015);
    assert.equal(await cashOf(ex), 750);
    assert.equal(await Movement.countDocuments({ userId }), 1, 'solo la compra: el efectivo observado ya cuadra');
    const repeated = await send(token, capture, key('c1-otra-vez'));
    assert.equal(repeated.status, 201);
    assert.equal((repeated.body as { unchanged: number }).unchanged, 1);
    assert.equal(await Movement.countDocuments({ userId }), 1);
    assert.equal(await qtyOf(btc), 0.015);
    assert.equal((await send(token, { ...capture, cash: 500, lines: [{ ...capture.lines[0], quantity: 0.02 }] }, key('c2'))).status, 201);
    assert.equal(await qtyOf(btc), 0.02);
    assert.equal(await cashOf(ex), 500);
  });

  it('transferencia desde otra cuenta propia: el dinero se mueve, no es aportación ni se cuenta dos veces', async () => {
    const { userId, token } = await person();
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1000 }))._id);
    const ex = await exchange(userId, 0);
    const reply = await send(token, { account: { id: ex }, lines: [{ new: { name: 'Ethereum', symbol: 'ETH' }, quantity: 1, change: 'buy', spentEur: 300, funding: { fromAccountId: bank } }] }, key('traspaso'));
    assert.equal(reply.status, 201);
    assert.equal(await cashOf(bank), 700);
    assert.equal(await cashOf(ex), 0);
    assert.equal(await contributions(userId), 0);
    const eth = (reply.body as { created: string[] }).created[0];
    assert.equal(await qtyOf(eth), 1);
    assert.equal((await Holding.findById(eth).lean())!.costBasis, 300);
  });

  it('dinero nuevo: aportación + compra; el efectivo de la cuenta no cambia', async () => {
    const { userId, token } = await person();
    const ex = await exchange(userId, 200);
    const btc = await coin(userId, ex, 'Bitcoin', 0);
    assert.equal((await send(token, { account: { id: ex }, lines: [{ holdingId: btc, quantity: 0.002, change: 'buy', spentEur: 100, funding: 'new' }] })).status, 201);
    assert.equal(await cashOf(ex), 200);
    assert.equal(await qtyOf(btc), 0.002);
    assert.equal(await contributions(userId), 100);
  });

  it('captura parcial: lo que no sale no se toca; quitarlo exige confirmación y deja traza', async () => {
    const { userId, token } = await person();
    const ex = await exchange(userId, 0);
    const btc = await coin(userId, ex, 'Bitcoin', 0.01);
    const eth = await coin(userId, ex, 'Ethereum', 2);
    assert.equal((await send(token, { account: { id: ex }, lines: [{ holdingId: btc, quantity: 0.01 }] })).status, 201);
    assert.equal(await qtyOf(eth), 2);
    assert.equal((await send(token, { account: { id: ex }, lines: [], removeMissing: [eth] })).status, 400);
    assert.equal(await qtyOf(eth), 2);
    assert.equal((await send(token, { account: { id: ex }, lines: [], removeMissing: [eth], confirmRemoval: true })).status, 201);
    const gone = (await Holding.findById(eth).lean())!;
    assert.equal(gone.quantity, 0);
    assert.equal(gone.corrections.length, 1);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });

  it('fallo intermedio: se deshace la importación entera (cuenta nueva, piezas, compras y efectivo)', async () => {
    const { userId, token } = await person();
    const ex = await exchange(userId, 1000);
    const btc = await coin(userId, ex, 'Bitcoin', 0);
    const plan = imports.readImportPlan({ account: { id: ex }, cash: 600, lines: [{ holdingId: btc, quantity: 0.002, change: 'buy', spentEur: 100, funding: 'cash' }, { new: { name: 'Solana', symbol: 'SOL' }, quantity: 3, change: 'existing' }] });
    await assert.rejects(() => imports.importWallet(userId, plan, null, { afterLine: async (index) => { if (index === 1) throw new Error('cae en la segunda línea'); } }));
    assert.equal(await cashOf(ex), 1000);
    assert.equal(await qtyOf(btc), 0);
    assert.equal(await Holding.countDocuments({ userId }), 1);
    assert.equal(await Movement.countDocuments({ userId }), 0);
    // Por HTTP: la segunda línea apunta a una pieza de otra cuenta → 404 y nada de la primera queda.
    const other = await exchange(userId, 0);
    const foreign = await coin(userId, other, 'Ajena', 1);
    const reply = await send(token, { account: { id: ex }, lines: [{ holdingId: btc, quantity: 0.002, change: 'buy', spentEur: 100, funding: 'cash' }, { holdingId: foreign, quantity: 2 }] });
    assert.equal(reply.status, 404);
    assert.equal(await cashOf(ex), 1000);
    assert.equal(await qtyOf(btc), 0);
    assert.equal(await Movement.countDocuments({ userId }), 0);
    // Y una cuenta nueva no queda a medias.
    const fresh = await send(token, { account: { new: { name: 'Nueva' } }, cash: 50, lines: [{ holdingId: foreign, quantity: 1 }] });
    assert.equal(fresh.status, 404);
    assert.equal(await Account.countDocuments({ userId, name: 'Nueva' }), 0);
  });

  it('aislamiento: nadie importa en la cuenta de otro ni usa sus piezas o su dinero', async () => {
    const ana = await person();
    const luis = await person();
    const anaEx = await exchange(ana.userId, 1000);
    const anaBtc = await coin(ana.userId, anaEx, 'Bitcoin', 0.01);
    const luisEx = await exchange(luis.userId, 0);
    assert.equal((await send(luis.token, { account: { id: anaEx }, lines: [] })).status, 404);
    assert.equal((await send(luis.token, { account: { id: luisEx }, lines: [{ holdingId: anaBtc, quantity: 1 }] })).status, 404);
    const stolen = await send(luis.token, { account: { id: luisEx }, lines: [{ new: { name: 'X' }, quantity: 1, change: 'buy', spentEur: 100, funding: { fromAccountId: anaEx } }] });
    assert.ok(stolen.status === 400 || stolen.status === 404);
    assert.equal(await cashOf(anaEx), 1000);
    assert.equal(await qtyOf(anaBtc), 0.01);
    assert.equal(await Holding.countDocuments({ userId: luis.userId }), 0);
  });
});
