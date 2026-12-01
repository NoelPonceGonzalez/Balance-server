/**
 * Idempotencia financiera (B018) con MongoDB real en memoria (replica set de un nodo, transacciones reales).
 * Se prueba por HTTP (rutas reales, autenticación real) y en el servicio. Nunca usa producción: base patrimonio_test.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

const uri = await startTestDatabase();
const mongoose = (await import('mongoose')).default;
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { LimitOrder } = await import('../models/LimitOrder.js');
const { IdempotencyRecord } = await import('../models/IdempotencyRecord.js');
const { signToken } = await import('../middleware/auth.js');
const movementRoutes = (await import('../routes/movements.js')).default;
const limitRoutes = (await import('../routes/limits.js')).default;
const ledger = await import('./ledger.js');
const { idempotentTransaction } = await import('./idempotency.js');
const { requestFingerprint } = await import('../domain/idempotency.js');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/movements', movementRoutes);
  app.use('/api/limits', limitRoutes);
  // Igual que el manejador de errores de src/index.ts.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Error interno del servidor.' });
  });
  return app;
}

let server: Server;
let base = '';

async function listen() {
  server = buildApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeServer() {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

type Reply = { status: number; body: Record<string, unknown>; replayed: boolean };

async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Reply> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

let seq = 0;
async function person() {
  seq += 1;
  const user = await User.create({ email: `p${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  const id = String(user._id);
  return { id, token: signToken(id, user.email) };
}

async function bank(userId: string, balance: number) {
  const account = await Account.create({ userId, name: 'Banco de prueba', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance });
  return String(account._id);
}

const balanceOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const movementsOf = (userId: string) => Movement.countDocuments({ userId });
const key = (label: string) => `prueba-${label}-${'0123456789abcdef'.slice(0, 16)}`;

function expense(accountId: string, amount: number, extra: Record<string, unknown> = {}) {
  return { type: 'expense', date: '2026-11-20', amount, currency: 'EUR', description: 'Compra', accountId, applyToBalances: true, ...extra };
}

describe('idempotencia de operaciones financieras (B018)', () => {
  before(async () => {
    await clearTestDatabase();
    await listen();
  });
  beforeEach(async () => clearTestDatabase());
  after(async () => {
    await closeServer();
    await stopTestDatabase();
  });

  it('1. operación normal: un movimiento, saldo restado una vez y resultado guardado con índice único', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const res = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('normal'));
    assert.equal(res.status, 201);
    assert.equal(res.replayed, false);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
    const record = await IdempotencyRecord.findOne({ userId: id, key: key('normal') }).lean();
    assert.equal(record?.status, 201);
    assert.equal((record?.body as { id: string }).id, res.body.id);
    const indexes = await IdempotencyRecord.collection.indexes();
    assert.ok(indexes.some((index) => index.name === 'user_key_unique' && index.unique === true));
  });

  it('2. reintento tras perder la respuesta: devuelve el mismo movimiento y no vuelve a restar', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const first = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('perdida'));
    // El cliente no llegó a ver `first`: reintenta con la misma clave.
    const retry = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('perdida'));
    assert.equal(retry.status, 201);
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.body, first.body);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
  });

  it('3. cuatro reintentos consecutivos: un solo movimiento', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const replies: Reply[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) replies.push(await call(token, 'POST', '/api/movements', expense(accountId, 30), key('cuatro')));
    assert.deepEqual(replies.map((reply) => reply.status), [201, 201, 201, 201, 201]);
    assert.deepEqual(replies.map((reply) => reply.replayed), [false, true, true, true, true]);
    assert.equal(new Set(replies.map((reply) => reply.body.id)).size, 1);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
  });

  it('4. peticiones simultáneas con la misma clave: se ejecuta una y las demás reciben su resultado', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const replies = await Promise.all(Array.from({ length: 6 }, () => call(token, 'POST', '/api/movements', expense(accountId, 30), key('simultanea'))));
    assert.deepEqual(replies.map((reply) => reply.status), [201, 201, 201, 201, 201, 201]);
    assert.equal(new Set(replies.map((reply) => reply.body.id)).size, 1);
    assert.equal(replies.filter((reply) => !reply.replayed).length, 1);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
    assert.equal(await IdempotencyRecord.countDocuments({ userId: id }), 1);
  });

  it('4b. también en el servicio: llamadas simultáneas con la misma clave apuntan una sola vez', async () => {
    const { id } = await person();
    const accountId = await bank(id, 100);
    const input = { type: 'expense' as const, date: '2026-11-21', amount: 12.5, currency: 'EUR', description: 'Servicio', accountId, applyToBalances: true };
    const idem = { key: key('servicio'), scope: 'POST /api/movements', requestHash: requestFingerprint('POST /api/movements', input) };
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => ledger.createMovementOnce(id, input, idem)));
    assert.equal(new Set(outcomes.map((outcome) => outcome.body.id)).size, 1);
    assert.equal(outcomes.filter((outcome) => !outcome.replayed).length, 1);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 87.5);
  });

  it('5. dos compras legítimas e idénticas con claves distintas son dos operaciones', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const first = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('legitima-a'));
    assert.equal(first.status, 201);
    // La segunda, idéntica, recibe el aviso de duplicado de siempre (sin guardar nada)...
    const warned = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('legitima-b'));
    assert.equal(warned.status, 409);
    assert.equal(warned.body.code, 'duplicate');
    assert.equal(await movementsOf(id), 1);
    // ...y al confirmarla con la misma clave se apunta: el aviso no consumió la clave.
    const second = await call(token, 'POST', '/api/movements', expense(accountId, 30, { confirmDuplicate: true }), key('legitima-b'));
    assert.equal(second.status, 201);
    assert.equal(second.replayed, false);
    assert.notEqual(second.body.id, first.body.id);
    assert.equal(await movementsOf(id), 2);
    assert.equal(await balanceOf(accountId), 40);
  });

  it('6. la misma clave con otros datos se rechaza sin tocar nada', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    await call(token, 'POST', '/api/movements', expense(accountId, 30), key('otros-datos'));
    const other = await call(token, 'POST', '/api/movements', expense(accountId, 31), key('otros-datos'));
    assert.equal(other.status, 422);
    assert.equal(other.body.code, 'idempotency_mismatch');
    // Tampoco vale en otra operación (otro endpoint).
    const elsewhere = await call(token, 'DELETE', `/api/movements/${String((await Movement.findOne({ userId: id }))!._id)}`, undefined, key('otros-datos'));
    assert.equal(elsewhere.status, 422);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
  });

  it('7. aislamiento: la misma clave en dos usuarios son dos operaciones; nadie recibe el resultado de otro', async () => {
    const ana = await person();
    const luis = await person();
    const anaBank = await bank(ana.id, 100);
    const luisBank = await bank(luis.id, 100);
    const fromAna = await call(ana.token, 'POST', '/api/movements', expense(anaBank, 30), key('compartida'));
    const fromLuis = await call(luis.token, 'POST', '/api/movements', expense(luisBank, 30), key('compartida'));
    assert.equal(fromLuis.status, 201);
    assert.equal(fromLuis.replayed, false);
    assert.notEqual(fromLuis.body.id, fromAna.body.id);
    // Luis reutiliza su clave con los datos de Ana: no ve ni toca nada de Ana.
    const intruder = await call(luis.token, 'POST', '/api/movements', expense(anaBank, 30), key('compartida'));
    assert.equal(intruder.status, 422);
    assert.equal(await movementsOf(ana.id), 1);
    assert.equal(await movementsOf(luis.id), 1);
    assert.equal(await balanceOf(anaBank), 70);
    assert.equal(await balanceOf(luisBank), 70);
  });

  it('8. si la transacción falla después de escribir, no queda ni saldo, ni movimiento, ni clave; el reintento la ejecuta una vez', async () => {
    const { id } = await person();
    const accountId = await bank(id, 100);
    const idem = { key: key('fallo'), scope: 'prueba:fallo', requestHash: requestFingerprint('prueba:fallo', { amount: 30 }) };
    let attempts = 0;
    const work = async (session: import('mongoose').ClientSession) => {
      attempts += 1;
      await Account.updateOne({ _id: accountId, userId: id }, { $inc: { balance: -30 } }).session(session);
      if (attempts === 1) throw new Error('caída a mitad de la operación');
      return { ok: true, attempts };
    };
    await assert.rejects(() => idempotentTransaction(id, idem, 201, work), /caída a mitad/);
    assert.equal(await balanceOf(accountId), 100);
    assert.equal(await IdempotencyRecord.countDocuments({ userId: id }), 0);
    const recovered = await idempotentTransaction(id, idem, 201, work);
    assert.equal(recovered.replayed, false);
    assert.equal(await balanceOf(accountId), 70);
    const again = await idempotentTransaction(id, idem, 201, work);
    assert.equal(again.replayed, true);
    assert.deepEqual(again.body, { ok: true, attempts: 2 });
    assert.equal(attempts, 2);
    assert.equal(await balanceOf(accountId), 70);
  });

  it('8b. un movimiento que falla al guardarse (tras mover el saldo en la transacción) no deja nada', async () => {
    const { id } = await person();
    const accountId = await bank(id, 100);
    // La descripción supera el máximo del esquema: falla en Movement.create, después de persistBooks.
    const broken = { type: 'expense' as const, date: '2026-11-20', amount: 30, currency: 'EUR', description: 'x'.repeat(600), accountId, applyToBalances: true };
    const idem = { key: key('fallo-mov'), scope: 'POST /api/movements', requestHash: requestFingerprint('POST /api/movements', broken) };
    await assert.rejects(() => ledger.createMovementOnce(id, broken, idem));
    assert.equal(await balanceOf(accountId), 100);
    assert.equal(await movementsOf(id), 0);
    assert.equal(await IdempotencyRecord.countDocuments({ userId: id }), 0);
  });

  it('9. el resultado sobrevive a un reinicio: tras reconectar, el reintento no duplica', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const first = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('reinicio'));
    // Reinicio: se cierra el servidor HTTP y la conexión a MongoDB, y se levantan de nuevo.
    await closeServer();
    await mongoose.disconnect();
    await mongoose.connect(uri, { dbName: 'patrimonio_test' });
    await listen();
    const retry = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('reinicio'));
    assert.equal(retry.status, 201);
    assert.equal(retry.replayed, true);
    assert.equal(retry.body.id, first.body.id);
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
  });

  it('sin clave (clientes antiguos) todo funciona como antes', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    assert.equal((await call(token, 'POST', '/api/movements', expense(accountId, 30))).status, 201);
    const again = await call(token, 'POST', '/api/movements', expense(accountId, 30));
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'duplicate');
    assert.equal(await movementsOf(id), 1);
    assert.equal(await balanceOf(accountId), 70);
    assert.equal(await IdempotencyRecord.countDocuments({}), 0);
    const bad = await call(token, 'POST', '/api/movements', expense(accountId, 1), 'mal');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'idempotency_key');
  });

  it('editar y borrar con clave: los reintentos no revierten dos veces', async () => {
    const { id, token } = await person();
    const accountId = await bank(id, 100);
    const created = await call(token, 'POST', '/api/movements', expense(accountId, 30), key('editar-alta'));
    const movementId = String(created.body.id);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const edit = await call(token, 'PATCH', `/api/movements/${movementId}`, expense(accountId, 50), key('editar'));
      assert.equal(edit.status, 200);
    }
    assert.equal(await balanceOf(accountId), 50);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const removed = await call(token, 'DELETE', `/api/movements/${movementId}`, undefined, key('borrar'));
      assert.equal(removed.status, 200);
      assert.equal(removed.replayed, attempt > 0);
    }
    assert.equal(await movementsOf(id), 0);
    assert.equal(await balanceOf(accountId), 100);
  });

  it('órdenes límite: reintentos y simultáneas con la misma clave crean una sola orden; cancelar dos veces no falla', async () => {
    const { id, token } = await person();
    const account = await Account.create({ userId: id, name: 'Exchange', platform: 'Prueba', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: 1000 });
    const holding = await Holding.create({ userId: id, accountId: account._id, name: 'Bitcoin', assetClass: 'crypto', currency: 'EUR', quantity: 0, quoteId: 'bitcoin', symbol: 'BTC' });
    const order = { asset: 'bitcoin', spendEur: 100, limitPrice: 50000, limitCurrency: 'USD', holdingId: String(holding._id) };
    const first = await call(token, 'POST', '/api/limits', order, key('orden'));
    assert.equal(first.status, 201);
    const retries = await Promise.all(Array.from({ length: 4 }, () => call(token, 'POST', '/api/limits', order, key('orden'))));
    for (const retry of retries) {
      assert.equal(retry.status, 201);
      assert.equal(retry.replayed, true);
      assert.deepEqual(retry.body, first.body);
    }
    assert.equal(await LimitOrder.countDocuments({ userId: id }), 1);
    const mismatch = await call(token, 'POST', '/api/limits', { ...order, spendEur: 101 }, key('orden'));
    assert.equal(mismatch.status, 422);
    assert.equal(await LimitOrder.countDocuments({ userId: id }), 1);
    const orderId = String((first.body.order as { _id: string })._id);
    assert.equal((await call(token, 'POST', `/api/limits/${orderId}/cancel`)).status, 200);
    const twice = await call(token, 'POST', `/api/limits/${orderId}/cancel`);
    assert.equal(twice.status, 200);
    assert.equal((twice.body.order as { status: string }).status, 'cancelled');
    assert.equal(await balanceOf(String(account._id)), 1000);
  });
});
