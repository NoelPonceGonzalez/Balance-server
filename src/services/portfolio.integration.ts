/**
 * 3.D — integridad de cuentas, piezas y operaciones de inversión con MongoDB real en memoria (replica set).
 * En cada caso: saldo, posiciones, libro (saldo = partida + efectos de los movimientos) y patrimonio. Base patrimonio_test.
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
const { Wallet } = await import('../models/Wallet.js');
const { signToken } = await import('../middleware/auth.js');
const { externalFlowSign, roundMoney } = await import('../domain/finance.js');
const accounts = await import('./accounts.js');
const ledger = await import('./ledger.js');

let server: Server;
let base = '';
let seq = 0;

type Reply = { status: number; body: Record<string, unknown>; replayed: boolean };

async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Reply> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

const key = (label: string) => `cartera-${label}-0123456789abcdef`;

async function person() {
  seq += 1;
  const user = await User.create({ email: `c${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

/** Cuenta creada por la API (saldo de partida = registro, no movimiento). Devuelve el id y la partida. */
async function account(token: string, balance: number, extra: Record<string, unknown> = {}) {
  const res = await call(token, 'POST', '/api/accounts', { name: `Cuenta ${seq}`, platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance, ...extra });
  assert.equal(res.status, 201);
  return { id: String((res.body.account as { _id: string })._id), opening: balance };
}

const balanceOf = async (id: string) => (await Account.findById(id).lean())!.balance;

/** Libro: el saldo tiene que ser la partida más lo que han movido los movimientos (ni más ni menos). */
async function ledgerBalance(accountId: string, opening: number) {
  const rows = await Movement.find({ $or: [{ accountId }, { counterAccountId: accountId }] }).lean();
  const moved = rows.reduce((sum, row) => {
    const deltas = ((row.effects as { accountDeltas?: { accountId: string; amount: number }[] } | null)?.accountDeltas || []);
    return sum + deltas.filter((delta) => String(delta.accountId) === accountId).reduce((inner, delta) => inner + Number(delta.amount), 0);
  }, 0);
  return roundMoney(opening + moved);
}

/** Patrimonio en euros: efectivo de las cuentas no archivadas + piezas a su precio. */
async function netWorth(userId: string) {
  const open = await Account.find({ userId, archived: { $ne: true } }).lean();
  const ids = new Set(open.map((row) => String(row._id)));
  const pieces = await Holding.find({ userId }).lean();
  const cash = open.reduce((sum, row) => sum + row.balance, 0);
  const held = pieces.filter((row) => ids.has(String(row.accountId))).reduce((sum, row) => sum + row.quantity * (row.unitMarketValue ?? 0), 0);
  return roundMoney(cash + held);
}

async function piece(token: string, accountId: string, extra: Record<string, unknown> = {}, idem?: string) {
  const res = await call(token, 'POST', '/api/holdings', { accountId, name: 'Bitcoin', symbol: 'BTC', assetClass: 'crypto', currency: 'EUR', quantity: 0, unitMarketValue: 50000, ...extra }, idem);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return String((res.body.holding as { _id: string })._id);
}

function move(accountId: string, type: string, amount: number, extra: Record<string, unknown> = {}) {
  return { type, date: '2026-11-20', amount, currency: 'EUR', description: `${type} ${amount}`, accountId, applyToBalances: true, confirmDuplicate: true, ...extra };
}

describe('3.D: integridad de cuentas, piezas y operaciones', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/accounts', (await import('../routes/accounts.js')).default);
    app.use('/api/holdings', (await import('../routes/holdings.js')).default);
    app.use('/api/wallets', (await import('../routes/wallets.js')).default);
    app.use('/api/movements', (await import('../routes/movements.js')).default);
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

  it('compra y venta normales: el efectivo pasa a la pieza y vuelve; el patrimonio no cambia', async () => {
    const { userId, token } = await person();
    const ex = await account(token, 1000, { kind: 'exchange', tracking: 'positions' });
    const btc = await piece(token, ex.id);
    const worth = await netWorth(userId);
    assert.equal((await call(token, 'POST', '/api/movements', move(ex.id, 'buy', 100, { holdingId: btc, quantity: 0.002 }), key('compra'))).status, 201);
    assert.equal(await balanceOf(ex.id), 900);
    assert.equal((await Holding.findById(btc).lean())!.quantity, 0.002);
    assert.equal(await netWorth(userId), worth);
    assert.equal((await call(token, 'POST', '/api/movements', move(ex.id, 'sell', 50, { holdingId: btc, quantity: 0.001 }), key('venta'))).status, 201);
    assert.equal(await balanceOf(ex.id), 950);
    assert.equal((await Holding.findById(btc).lean())!.quantity, 0.001);
    assert.equal(await netWorth(userId), worth);
    assert.equal(await ledgerBalance(ex.id, ex.opening), await balanceOf(ex.id));
  });

  it('compra por tramos (lote de una pieza): los reintentos y las peticiones simultáneas lo apuntan una vez; no toca el efectivo', async () => {
    const { token } = await person();
    const ex = await account(token, 1000, { kind: 'exchange', tracking: 'positions' });
    const btc = await piece(token, ex.id);
    const lot = { buy: { at: '2026-11-20T10:00', spentEur: 100, mode: 'manual', quantity: 0.002 } };
    const replies = [await call(token, 'PATCH', `/api/holdings/${btc}`, lot, key('lote'))];
    replies.push(...(await Promise.all(Array.from({ length: 4 }, () => call(token, 'PATCH', `/api/holdings/${btc}`, lot, key('lote'))))));
    assert.ok(replies.every((reply) => reply.status === 200));
    let held = (await Holding.findById(btc).lean())!;
    assert.equal(held.quantity, 0.002);
    assert.equal(held.costBasis, 100);
    assert.equal(held.buys.length, 1);
    assert.equal(await balanceOf(ex.id), 1000, 'registrar un lote no resta efectivo (regla vigente, B030)');
    // Otro lote legítimo e igual: otra clave, otro tramo.
    assert.equal((await call(token, 'PATCH', `/api/holdings/${btc}`, lot, key('lote-2'))).status, 200);
    held = (await Holding.findById(btc).lean())!;
    assert.equal(held.quantity, 0.004);
    assert.equal(held.buys.length, 2);
    assert.equal(await Movement.countDocuments({}), 0);
  });

  it('aportación y retirada: dinero nuevo que entra y sale; cuentan como aportación', async () => {
    const { userId, token } = await person();
    const bank = await account(token, 100);
    const worth = await netWorth(userId);
    assert.equal((await call(token, 'POST', '/api/movements', move(bank.id, 'deposit', 200), key('aporta'))).status, 201);
    assert.equal((await call(token, 'POST', '/api/movements', move(bank.id, 'withdrawal', 50), key('retira'))).status, 201);
    assert.equal(await balanceOf(bank.id), 250);
    assert.equal(await netWorth(userId), worth + 150);
    const rows = await Movement.find({ userId }).lean();
    assert.equal(rows.reduce((sum, row) => sum + externalFlowSign(row.type) * row.amount, 0), 150);
    assert.equal(await ledgerBalance(bank.id, bank.opening), 250);
  });

  it('transferencia interna: mueve dinero entre cuentas sin crear ni quitar patrimonio y no es un ingreso', async () => {
    const { userId, token } = await person();
    const a = await account(token, 500);
    const b = await account(token, 100);
    const worth = await netWorth(userId);
    assert.equal((await call(token, 'POST', '/api/movements', move(a.id, 'transfer', 200, { counterAccountId: b.id }), key('traspaso'))).status, 201);
    assert.equal(await balanceOf(a.id), 300);
    assert.equal(await balanceOf(b.id), 300);
    assert.equal(await netWorth(userId), worth);
    assert.equal(externalFlowSign('transfer'), 0);
    assert.equal(await ledgerBalance(a.id, a.opening), 300);
    assert.equal(await ledgerBalance(b.id, b.opening), 300);
  });

  it('RF3 ajuste manual de saldo: queda en el libro como ajuste, con el saldo pedido, una vez, y se puede deshacer', async () => {
    const { userId, token } = await person();
    const bank = await account(token, 1000);
    const replies = [];
    for (let attempt = 0; attempt < 3; attempt += 1) replies.push(await call(token, 'PATCH', `/api/accounts/${bank.id}`, { balance: 1250 }, key('saldo')));
    assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200]);
    assert.equal((replies[0].body.account as { balance: number }).balance, 1250);
    assert.equal(await balanceOf(bank.id), 1250);
    let adjustments = await Movement.find({ userId, type: 'adjustment' }).lean();
    assert.equal(adjustments.length, 1);
    assert.equal(adjustments[0].source, 'balance');
    assert.equal(adjustments[0].direction, 'in');
    assert.equal(adjustments[0].amount, 250);
    assert.equal(externalFlowSign('adjustment'), 0, 'una corrección no es aportación');
    // El mismo saldo otra vez (sin clave): no apunta nada.
    assert.equal((await call(token, 'PATCH', `/api/accounts/${bank.id}`, { balance: 1250 })).status, 200);
    // Bajar y cambiar el nombre en la misma petición.
    assert.equal((await call(token, 'PATCH', `/api/accounts/${bank.id}`, { balance: 1200, name: 'Banco corregido' })).status, 200);
    adjustments = await Movement.find({ userId, type: 'adjustment' }).sort({ createdAt: 1 }).lean();
    assert.equal(adjustments.length, 2);
    assert.equal(adjustments[1].direction, 'out');
    assert.equal(adjustments[1].amount, 50);
    assert.equal((await Account.findById(bank.id).lean())!.name, 'Banco corregido');
    assert.equal(await ledgerBalance(bank.id, bank.opening), 1200);
    // Deshacer el ajuste devuelve el saldo anterior.
    await ledger.deleteMovement(userId, String(adjustments[1]._id));
    assert.equal(await balanceOf(bank.id), 1250);
    assert.equal(await ledgerBalance(bank.id, bank.opening), 1250);
  });

  it('RF3 en cuentas archivadas y en monedas no fiat', async () => {
    const { userId, token } = await person();
    const old = await account(token, 300);
    await call(token, 'PATCH', `/api/accounts/${old.id}`, { archived: true });
    assert.equal((await call(token, 'PATCH', `/api/accounts/${old.id}`, { balance: 280 })).status, 200);
    assert.equal(await balanceOf(old.id), 280);
    assert.equal(await ledgerBalance(old.id, old.opening), 280);
    const usdt = await account(token, 10, { kind: 'exchange', currency: 'USDT', eurPerUnit: 0.92 });
    assert.equal((await call(token, 'PATCH', `/api/accounts/${usdt.id}`, { balance: 12.5 })).status, 200);
    assert.equal(await balanceOf(usdt.id), 12.5);
    assert.equal(await Movement.countDocuments({ userId, accountId: usdt.id }), 0, 'fuera de fiat se escribe directo (B030)');
  });

  it('registro de una posición existente: no es una compra ni mueve efectivo; los reintentos no la duplican', async () => {
    const { userId, token } = await person();
    const ex = await account(token, 1000, { kind: 'exchange', tracking: 'positions' });
    const worth = await netWorth(userId);
    const body = { accountId: ex.id, name: 'Reloj', assetClass: 'other', currency: 'EUR', quantity: 2, unitMarketValue: 50, costBasis: 80 };
    const first = await call(token, 'POST', '/api/holdings', body, key('pieza'));
    const again = await Promise.all(Array.from({ length: 3 }, () => call(token, 'POST', '/api/holdings', body, key('pieza'))));
    assert.equal(first.status, 201);
    assert.ok(again.every((reply) => reply.status === 201 && reply.replayed));
    assert.equal(await Holding.countDocuments({ userId }), 1);
    assert.equal(await balanceOf(ex.id), 1000);
    assert.equal(await Movement.countDocuments({ userId }), 0);
    assert.equal(await netWorth(userId), worth + 100);
    // Otra pieza igual es legítima con otra clave.
    assert.equal((await call(token, 'POST', '/api/holdings', body, key('pieza-2'))).status, 201);
    assert.equal(await Holding.countDocuments({ userId }), 2);
  });

  it('fallos parciales: la cuenta repartida, la edición de cuenta y la de pieza se deshacen enteras', async () => {
    const { userId, token } = await person();
    const draft = { name: 'Bróker', platform: 'Prueba', kind: 'broker', tracking: 'positions', liquid: 500, lines: [{ name: 'ETF', assetClass: 'etf', amount: 300 }, { name: 'Acción', assetClass: 'stock', amount: 200 }] };
    await assert.rejects(() => accounts.createSplitOnce(userId, draft, null, { midway: async () => { throw new Error('cae tras la primera pieza'); } }));
    assert.equal(await Account.countDocuments({ userId }), 0);
    assert.equal(await Holding.countDocuments({ userId }), 0);
    const split = await call(token, 'POST', '/api/accounts/split', draft, key('reparto'));
    const splitAgain = await call(token, 'POST', '/api/accounts/split', draft, key('reparto'));
    assert.equal(split.status, 201);
    assert.equal(splitAgain.body.id, split.body.id);
    assert.equal(await Account.countDocuments({ userId }), 1);
    assert.equal(await Holding.countDocuments({ userId }), 2);
    const bank = await account(token, 1000);
    await assert.rejects(() => accounts.editAccountOnce(userId, bank.id, { fields: { name: 'No debe quedar' }, balance: 2000 }, null, { midway: async () => { throw new Error('cae a mitad'); } }));
    const after = (await Account.findById(bank.id).lean())!;
    assert.equal(after.balance, 1000);
    assert.notEqual(after.name, 'No debe quedar');
    assert.equal(await Movement.countDocuments({ userId }), 0);
    // Pieza: el nombre se cambia antes de una skin no válida; nada queda.
    const ex = await account(token, 0, { kind: 'exchange', tracking: 'positions' });
    const btc = await piece(token, ex.id);
    const broken = await call(token, 'PATCH', `/api/holdings/${btc}`, { name: 'No debe quedar', quoteSource: 'csfloat', quoteId: '???' });
    assert.equal(broken.status, 400);
    assert.equal((await Holding.findById(btc).lean())!.name, 'Bitcoin');
  });

  it('concurrencia: correcciones de saldo simultáneas dejan el libro cuadrado; la misma clave no repite', async () => {
    const { userId, token } = await person();
    const bank = await account(token, 1000);
    const same = await Promise.all(Array.from({ length: 5 }, () => call(token, 'PATCH', `/api/accounts/${bank.id}`, { balance: 1100 }, key('saldo-simul'))));
    assert.ok(same.every((reply) => reply.status === 200));
    assert.equal(await Movement.countDocuments({ userId }), 1);
    const targets = [1200, 1300, 900, 1050];
    const mixed = await Promise.all(targets.map((balance) => call(token, 'PATCH', `/api/accounts/${bank.id}`, { balance })));
    assert.ok(mixed.every((reply) => reply.status === 200));
    const final = await balanceOf(bank.id);
    assert.ok(targets.includes(final));
    assert.equal(await ledgerBalance(bank.id, bank.opening), final);
    // Apuntes de cartera con la misma clave.
    const entry = { name: 'Café', amount: 3, date: '2026-11-20', direction: 'out', accountName: 'Banco' };
    await Promise.all(Array.from({ length: 4 }, () => call(token, 'POST', `/api/wallets/${bank.id}/entries`, entry, key('apunte'))));
    assert.equal((await Wallet.findOne({ userId, accountId: bank.id }).lean())!.entries.length, 1);
    await call(token, 'POST', `/api/wallets/${bank.id}/entries`, entry, key('apunte-2'));
    assert.equal(await Wallet.countDocuments({ userId }), 1);
    assert.equal((await Wallet.findOne({ userId, accountId: bank.id }).lean())!.entries.length, 2);
  });

  it('aislamiento: nadie corrige, registra ni apunta en las cuentas o piezas de otro', async () => {
    const ana = await person();
    const luis = await person();
    const anaBank = await account(ana.token, 1000, { kind: 'exchange', tracking: 'positions' });
    const anaPiece = await piece(ana.token, anaBank.id);
    assert.equal((await call(luis.token, 'PATCH', `/api/accounts/${anaBank.id}`, { balance: 1 })).status, 404);
    assert.equal((await call(luis.token, 'POST', '/api/holdings', { accountId: anaBank.id, name: 'X', assetClass: 'crypto', quantity: 1 })).status, 404);
    assert.equal((await call(luis.token, 'PATCH', `/api/holdings/${anaPiece}`, { quantity: 9 })).status, 404);
    assert.equal((await call(luis.token, 'POST', `/api/wallets/${anaBank.id}/entries`, { name: 'X', amount: 5, date: '2026-11-20', direction: 'in' })).status, 404);
    // La misma clave en dos usuarios no se mezcla.
    const luisBank = await account(luis.token, 50);
    assert.equal((await call(ana.token, 'PATCH', `/api/accounts/${anaBank.id}`, { balance: 1100 }, key('compartida'))).status, 200);
    assert.equal((await call(luis.token, 'PATCH', `/api/accounts/${luisBank.id}`, { balance: 60 }, key('compartida'))).status, 200);
    assert.equal(await balanceOf(anaBank.id), 1100);
    assert.equal(await balanceOf(luisBank.id), 60);
    assert.equal((await Holding.findById(anaPiece).lean())!.quantity, 0);
    assert.equal(await Wallet.countDocuments({}), 0);
    assert.equal(await ledgerBalance(anaBank.id, anaBank.opening), 1100);
    assert.equal(await ledgerBalance(luisBank.id, luisBank.opening), 60);
  });
});
