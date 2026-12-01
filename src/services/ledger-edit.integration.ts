/**
 * B020 — edición, borrado y reversión de movimientos con MongoDB real en memoria (replica set, transacciones).
 * En cada caso se comprueban saldos, posiciones y movimientos. Nunca usa producción: base patrimonio_test.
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
const { signToken } = await import('../middleware/auth.js');
const movementRoutes = (await import('../routes/movements.js')).default;
const ledger = await import('./ledger.js');
const orders = await import('./limit-orders.js');
const { requestFingerprint } = await import('../domain/idempotency.js');

type Input = Parameters<typeof ledger.createMovement>[1];

let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `e${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

async function bank(userId: string, balance: number, extra: Record<string, unknown> = {}) {
  const account = await Account.create({ userId, name: `Banco ${seq}`, platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance, ...extra });
  return String(account._id);
}

async function exchange(userId: string, balance: number) {
  const account = await Account.create({ userId, name: 'Exchange', platform: 'Prueba', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance });
  const coin = async (name: string, symbol: string, quoteId: string, quantity = 0) =>
    String((await Holding.create({ userId, accountId: account._id, name, assetClass: 'crypto', currency: 'EUR', quantity, quoteId, symbol }))._id);
  return { accountId: String(account._id), btc: await coin('Bitcoin', 'BTC', 'bitcoin'), eth: await coin('Ethereum', 'ETH', 'ethereum') };
}

const balanceOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const holdingOf = async (id: string) => {
  const row = (await Holding.findById(id).lean())!;
  return { quantity: row.quantity, costBasis: row.costBasis ?? null };
};
const countOf = (userId: string) => Movement.countDocuments({ userId });

function move(accountId: string, type: Input['type'], amount: number, extra: Partial<Input> = {}): Input {
  return { type, date: '2026-11-20', amount, currency: 'EUR', description: `${type} ${amount}`, accountId, applyToBalances: true, confirmDuplicate: true, ...extra };
}

const rejectsWith = (status: number, code?: string) => (error: { status?: number; code?: string }) => error.status === status && (code == null || error.code === code);

describe('B020: edición, borrado y reversión de movimientos', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/movements', movementRoutes);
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

  it('gastos e ingresos: editar y borrar mueven el saldo exactamente lo que toca', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const spent = await ledger.createMovement(userId, move(a, 'expense', 30));
    const earned = await ledger.createMovement(userId, move(a, 'income', 20));
    assert.equal(await balanceOf(a), 90);
    await ledger.updateMovement(userId, spent.id, move(a, 'expense', 45));
    await ledger.updateMovement(userId, earned.id, move(a, 'income', 25));
    assert.equal(await balanceOf(a), 80);
    await ledger.deleteMovement(userId, spent.id);
    assert.equal(await balanceOf(a), 125);
    await ledger.deleteMovement(userId, earned.id);
    assert.equal(await balanceOf(a), 100);
    assert.equal(await countOf(userId), 0);
  });

  it('importe, comisión y cuenta: la comisión sigue siendo comisión y cambiar de cuenta devuelve el dinero a la primera', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const b = await bank(userId, 200);
    const fee = await ledger.createMovement(userId, move(a, 'fee', 5));
    await ledger.updateMovement(userId, fee.id, move(a, 'fee', 7));
    const stored = await Movement.findById(fee.id).lean();
    assert.equal(stored!.type, 'fee');
    assert.equal(await balanceOf(a), 93);
    // Cambio de cuenta.
    await ledger.updateMovement(userId, fee.id, move(b, 'fee', 7));
    assert.equal(await balanceOf(a), 100);
    assert.equal(await balanceOf(b), 193);
    // La comisión de una compra es informativa (cuenta en comisiones, no en el saldo): se edita y se conserva.
    const ex = await exchange(userId, 1000);
    const bought = await ledger.createMovement(userId, move(ex.accountId, 'buy', 100, { holdingId: ex.btc, quantity: 0.5, fee: 1 }));
    await ledger.updateMovement(userId, bought.id, move(ex.accountId, 'buy', 100, { holdingId: ex.btc, quantity: 0.5, fee: 2.5 }));
    assert.equal((await Movement.findById(bought.id).lean())!.fee, 2.5);
    assert.equal(await balanceOf(ex.accountId), 900);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 0.5, costBasis: 100 });
  });

  it('ajuste de saldo: editarlo conserva su sentido', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const down = await ledger.createMovement(userId, move(a, 'adjustment', 30, { direction: 'out' }));
    assert.equal(await balanceOf(a), 70);
    await ledger.updateMovement(userId, down.id, move(a, 'adjustment', 40, { direction: 'out' }));
    assert.equal(await balanceOf(a), 60);
    assert.equal((await Movement.findById(down.id).lean())!.direction, 'out');
    await ledger.deleteMovement(userId, down.id);
    assert.equal(await balanceOf(a), 100);
  });

  it('transferencias: importe, destino y borrado', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const b = await bank(userId, 100);
    const c = await bank(userId, 100);
    const pass = await ledger.createMovement(userId, move(a, 'transfer', 40, { counterAccountId: b }));
    await ledger.updateMovement(userId, pass.id, move(a, 'transfer', 60, { counterAccountId: b }));
    assert.deepEqual([await balanceOf(a), await balanceOf(b), await balanceOf(c)], [40, 160, 100]);
    await ledger.updateMovement(userId, pass.id, move(a, 'transfer', 60, { counterAccountId: c }));
    assert.deepEqual([await balanceOf(a), await balanceOf(b), await balanceOf(c)], [40, 100, 160]);
    await ledger.deleteMovement(userId, pass.id);
    assert.deepEqual([await balanceOf(a), await balanceOf(b), await balanceOf(c)], [100, 100, 100]);
  });

  it('compras y ventas: revertir devuelve efectivo, cantidad y coste', async () => {
    const { userId } = await person();
    const ex = await exchange(userId, 1000);
    const bought = await ledger.createMovement(userId, move(ex.accountId, 'buy', 100, { holdingId: ex.btc, quantity: 0.5 }));
    const sold = await ledger.createMovement(userId, move(ex.accountId, 'sell', 60, { holdingId: ex.btc, quantity: 0.2 }));
    assert.equal(await balanceOf(ex.accountId), 960);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 0.3, costBasis: 60 });
    await ledger.updateMovement(userId, sold.id, move(ex.accountId, 'sell', 80, { holdingId: ex.btc, quantity: 0.25 }));
    assert.equal(await balanceOf(ex.accountId), 980);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 0.25, costBasis: 50 });
    await ledger.deleteMovement(userId, sold.id);
    assert.equal(await balanceOf(ex.accountId), 900);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 0.5, costBasis: 100 });
    await ledger.deleteMovement(userId, bought.id);
    assert.equal(await balanceOf(ex.accountId), 1000);
    assert.equal((await holdingOf(ex.btc)).quantity, 0);
    assert.equal(await countOf(userId), 0);
  });

  it('un fallo al revertir o al aplicar no deja nada a medias', async () => {
    const { userId } = await person();
    const ex = await exchange(userId, 1000);
    const bought = await ledger.createMovement(userId, move(ex.accountId, 'buy', 100, { holdingId: ex.btc, quantity: 0.5 }));
    const sold = await ledger.createMovement(userId, move(ex.accountId, 'sell', 90, { holdingId: ex.btc, quantity: 0.4 }));
    const snapshot = async () => ({ cash: await balanceOf(ex.accountId), btc: await holdingOf(ex.btc), moves: await countOf(userId), sold: (await Movement.findById(sold.id).lean())!.amount });
    const before = await snapshot();
    // a) Revertir la compra dejaría la pieza en negativo.
    await assert.rejects(() => ledger.deleteMovement(userId, bought.id), rejectsWith(400));
    // b) La reversión de la venta va bien, pero aplicar la nueva (vender más de lo que hay) falla.
    await assert.rejects(() => ledger.updateMovement(userId, sold.id, move(ex.accountId, 'sell', 90, { holdingId: ex.btc, quantity: 0.9 })), rejectsWith(400));
    // c) Falla al guardar el movimiento, DESPUÉS de haber escrito saldo y pieza en la transacción.
    await assert.rejects(() => ledger.updateMovement(userId, sold.id, move(ex.accountId, 'sell', 95, { holdingId: ex.btc, quantity: 0.3, description: 'x'.repeat(600) })));
    assert.deepEqual(await snapshot(), before);
  });

  it('cambio (venta + compra): o las dos patas o ninguna; los reintentos no lo repiten', async () => {
    const { userId, token } = await person();
    const ex = await exchange(userId, 1000);
    await Holding.updateOne({ _id: ex.btc }, { $set: { quantity: 1, costBasis: 200 } });
    const other = await exchange(userId, 0);
    const sell = move(ex.accountId, 'sell', 100, { holdingId: ex.btc, quantity: 0.5, description: 'Cambio' });
    // La compra apunta a una pieza de otra cuenta: falla la segunda pata, después de guardar la venta en la transacción.
    await assert.rejects(() => ledger.createSwapOnce(userId, sell, move(ex.accountId, 'buy', 100, { holdingId: other.eth, quantity: 2, description: 'Cambio' }), null), rejectsWith(400));
    assert.equal(await countOf(userId), 0);
    assert.equal(await balanceOf(ex.accountId), 1000);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 1, costBasis: 200 });
    // Patas de cuentas distintas: no es un cambio.
    await assert.rejects(() => ledger.createSwapOnce(userId, sell, move(other.accountId, 'buy', 100, { holdingId: other.eth, quantity: 2 }), null), rejectsWith(400));
    // Por HTTP, con clave y cuatro envíos (respuesta perdida): un solo cambio.
    const body = { sell, buy: move(ex.accountId, 'buy', 100, { holdingId: ex.eth, quantity: 2, description: 'Cambio' }) };
    const replies = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const res = await fetch(`${base}/api/movements/swap`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'cambio-0123456789abcdef' }, body: JSON.stringify(body) });
      replies.push({ status: res.status, body: await res.json() });
    }
    assert.deepEqual(replies.map((reply) => reply.status), [201, 201, 201, 201]);
    assert.equal(new Set(replies.map((reply) => JSON.stringify(reply.body))).size, 1);
    assert.equal(await countOf(userId), 2);
    assert.equal(await balanceOf(ex.accountId), 1000);
    assert.deepEqual(await holdingOf(ex.btc), { quantity: 0.5, costBasis: 100 });
    assert.equal((await holdingOf(ex.eth)).quantity, 2);
  });

  it('concurrencia: ediciones y borrado simultáneos dejan el saldo coherente con lo que queda; la misma clave no repite', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const spent = await ledger.createMovement(userId, move(a, 'expense', 10));
    await Promise.allSettled([20, 30, 40, 50, 60].map((amount) => ledger.updateMovement(userId, spent.id, move(a, 'expense', amount))));
    const after = (await Movement.findById(spent.id).lean())!;
    assert.equal(await balanceOf(a), 100 - after.amount);
    const results = await Promise.allSettled([
      ledger.updateMovement(userId, spent.id, move(a, 'expense', 70)),
      ledger.deleteMovement(userId, spent.id),
      ledger.updateMovement(userId, spent.id, move(a, 'expense', 80)),
    ]);
    assert.equal(results[1].status, 'fulfilled');
    const left = await Movement.findById(spent.id).lean();
    assert.equal(await balanceOf(a), left ? 100 - left.amount : 100);
    // Misma clave de borrado/edición repetida en paralelo: se aplica una vez.
    const again = await ledger.createMovement(userId, move(a, 'expense', 15));
    const input = move(a, 'expense', 25);
    const idem = { key: 'editar-0123456789abcdef', scope: `PATCH /api/movements/${again.id}`, requestHash: requestFingerprint(`PATCH /api/movements/${again.id}`, { ...input, confirmDuplicate: undefined }) };
    await Promise.all(Array.from({ length: 4 }, () => ledger.updateMovementOnce(userId, again.id, input, idem)));
    const removeIdem = { key: 'borrar-0123456789abcdef', scope: `DELETE /api/movements/${again.id}`, requestHash: requestFingerprint(`DELETE /api/movements/${again.id}`, {}) };
    const removed = await Promise.all(Array.from({ length: 4 }, () => ledger.deleteMovementOnce(userId, again.id, removeIdem)));
    assert.equal(removed.filter((outcome) => !outcome.replayed).length, 1);
    assert.equal(await countOf(userId), left ? 1 : 0);
    assert.equal(await balanceOf(a), left ? 100 - left.amount : 100);
  });

  it('cuentas archivadas: su movimiento se edita y borra en su cuenta; no se lleva a ella uno de otra', async () => {
    const { userId } = await person();
    const a = await bank(userId, 100);
    const b = await bank(userId, 100);
    const old = await ledger.createMovement(userId, move(a, 'expense', 30));
    const elsewhere = await ledger.createMovement(userId, move(b, 'expense', 10));
    await Account.updateOne({ _id: a }, { $set: { archived: true } });
    await ledger.updateMovement(userId, old.id, move(a, 'expense', 35));
    assert.equal(await balanceOf(a), 65);
    await assert.rejects(() => ledger.updateMovement(userId, elsewhere.id, move(a, 'expense', 10)), rejectsWith(400));
    await assert.rejects(() => ledger.updateMovement(userId, elsewhere.id, move(b, 'transfer', 10, { counterAccountId: a })), rejectsWith(400));
    await assert.rejects(() => ledger.createMovement(userId, move(a, 'expense', 1)), rejectsWith(400));
    assert.equal(await balanceOf(b), 90);
    assert.equal(String((await Movement.findById(elsewhere.id).lean())!.accountId), b);
    await ledger.deleteMovement(userId, old.id);
    assert.equal(await balanceOf(a), 100);
  });

  it('aislamiento: nadie edita, borra ni lleva movimientos a cuentas de otro', async () => {
    const ana = await person();
    const luis = await person();
    const anaBank = await bank(ana.userId, 100);
    const luisBank = await bank(luis.userId, 100);
    const anaMove = await ledger.createMovement(ana.userId, move(anaBank, 'expense', 30));
    const luisMove = await ledger.createMovement(luis.userId, move(luisBank, 'expense', 10));
    await assert.rejects(() => ledger.updateMovement(luis.userId, anaMove.id, move(luisBank, 'expense', 1)), rejectsWith(404));
    await assert.rejects(() => ledger.deleteMovement(luis.userId, anaMove.id), rejectsWith(404));
    await assert.rejects(() => ledger.updateMovement(luis.userId, luisMove.id, move(anaBank, 'expense', 10)), rejectsWith(400));
    const swapSell = move(anaBank, 'sell', 1, { holdingId: luisBank, quantity: 1 });
    await assert.rejects(() => ledger.createSwapOnce(luis.userId, swapSell, { ...swapSell, type: 'buy' }, null));
    assert.equal(await balanceOf(anaBank), 70);
    assert.equal(await balanceOf(luisBank), 90);
    assert.equal(await countOf(ana.userId), 1);
  });

  it('movimientos de órdenes límite: no se borran ni cambian de naturaleza; las correcciones conservan la orden y su único movimiento', async () => {
    const { userId } = await person();
    const ex = await exchange(userId, 1000);
    const placed = await orders.createLimitOrderOnce(userId, { asset: 'bitcoin', spendEur: 100, limitPrice: 50000, limitCurrency: 'EUR', holdingId: ex.btc }, null);
    const orderId = String((placed.body.order as { _id: string })._id);
    assert.equal(await orders.executeLimitOrder(orderId, 50000, 0.002), 'filled');
    const filled = await LimitOrder.findById(orderId).lean();
    const movementId = filled!.movementId;
    const fill = move(ex.accountId, 'buy', 100, { holdingId: ex.btc, quantity: 0.002, description: 'Orden límite Bitcoin a 50.000 €', category: 'Cripto' });
    await assert.rejects(() => ledger.deleteMovement(userId, movementId), rejectsWith(409, 'limit_order_movement'));
    await assert.rejects(() => ledger.updateMovement(userId, movementId, { ...fill, type: 'sell' }), rejectsWith(409, 'limit_order_movement'));
    await assert.rejects(() => ledger.updateMovement(userId, movementId, { ...fill, holdingId: ex.eth }), rejectsWith(409, 'limit_order_movement'));
    await assert.rejects(() => ledger.updateMovement(userId, movementId, { ...fill, applyToBalances: false }), rejectsWith(409, 'limit_order_movement'));
    assert.equal(await balanceOf(ex.accountId), 900);
    // Corrección permitida: importe y texto.
    await ledger.updateMovement(userId, movementId, { ...fill, amount: 101, description: 'Orden límite corregida' });
    const corrected = await Movement.findById(movementId).lean();
    assert.equal(String(corrected!.limitOrderId), orderId);
    assert.equal(corrected!.source, 'limit');
    assert.equal(await balanceOf(ex.accountId), 899);
    assert.equal((await LimitOrder.findById(orderId).lean())!.status, 'filled');
    assert.equal(await Movement.countDocuments({ limitOrderId: orderId }), 1);
    assert.equal(await orders.executeLimitOrder(orderId, 50000, 0.002), 'skipped');
    assert.equal(await countOf(userId), 1);
  });
});
