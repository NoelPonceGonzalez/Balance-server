/** RF5/RF6 (3.F): tiques personales atómicos e idempotentes, con justificante, con MongoDB real en memoria. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const mongoose = (await import('mongoose')).default;
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Movement } = await import('../models/Movement.js');
const { Receipt } = await import('../models/Receipt.js');
const { signToken } = await import('../middleware/auth.js');
const receipts = await import('./receipts.js');
const ledger = await import('./ledger.js');

let server: Server;
let base = '';
let seq = 0;
const photo = (seed: string) => `data:image/jpeg;base64,${Buffer.from(`foto-${seed}`).toString('base64')}`;

async function send(token: string, body: unknown, key?: string, method = 'POST', path = '/api/plans/tique') {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function person() {
  seq += 1;
  const user = await User.create({ email: `r${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 100 }))._id);
  return { userId, bank, token: signToken(userId, user.email) };
}
const cashOf = async (id: string) => (await Account.findById(id).lean())!.balance;

describe('RF5/RF6: tiques personales', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/plans', (await import('../routes/plans.js')).default);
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

  it('una línea (formato de siempre, solo el total): un gasto y su justificante enlazado', async () => {
    const p = await person();
    const reply = await send(p.token, { name: 'Supermercado', amount: 23.4, accountId: p.bank, receipt: photo('1') });
    assert.equal(reply.status, 201);
    assert.equal(await cashOf(p.bank), 76.6);
    const receipt = (await Receipt.findById(reply.body.receiptId).lean())!;
    assert.equal(receipt.lines.length, 1);
    const move = (await Movement.findById(receipt.lines[0].movementId).lean())!;
    assert.equal(String(move.receiptId), String(receipt._id));
    assert.equal(move.type, 'expense');
  });

  it('varias líneas en una sola operación; repetir con la misma clave o a la vez no resta dos veces', async () => {
    const p = await person();
    const body = { lines: [{ name: 'Fruta', amount: 5 }, { name: 'Pan', amount: 2.5 }, { name: 'Leche', amount: 1.2 }], accountId: p.bank, receipt: photo('2') };
    const replies = await Promise.all(Array.from({ length: 4 }, () => send(p.token, body, 'tique-0123456789abcdef')));
    assert.ok(replies.every((reply) => reply.status === 201 && reply.body.receiptId === replies[0].body.receiptId));
    assert.equal(await Receipt.countDocuments({ userId: p.userId }), 1);
    assert.equal(await Movement.countDocuments({ userId: p.userId }), 3);
    assert.equal(await cashOf(p.bank), 91.3);
  });

  it('el mismo tique otra vez (misma foto, otra clave) se avisa como repetido; con confirmación se apunta', async () => {
    const p = await person();
    const body = { name: 'Gasolina', amount: 40, accountId: p.bank, receipt: photo('3') };
    assert.equal((await send(p.token, body, 'tique-a-0123456789abcdef')).status, 201);
    const repeated = await send(p.token, body, 'tique-b-0123456789abcdef');
    assert.equal(repeated.status, 409);
    assert.equal(repeated.body.code, 'duplicate_receipt');
    assert.equal(await cashOf(p.bank), 60);
    assert.equal((await send(p.token, { ...body, confirmDuplicate: true }, 'tique-c-0123456789abcdef')).status, 201);
    assert.equal(await cashOf(p.bank), 20);
  });

  it('si una parte falla, no queda ningún gasto ni justificante', async () => {
    const p = await person();
    const draft = { accountId: p.bank, image: `data:image/jpeg;base64,${'A'.repeat(500_100)}`, lines: [{ name: 'Uno', amount: 1 }, { name: 'Dos', amount: 2 }], confirmDuplicate: false };
    await assert.rejects(() => receipts.saveReceiptOnce(p.userId, draft, null));
    assert.equal(await cashOf(p.bank), 100);
    assert.equal(await Movement.countDocuments({ userId: p.userId }), 0);
    assert.equal(await Receipt.countDocuments({ userId: p.userId }), 0);
    const invalid = await send(p.token, { lines: [{ name: 'Bien', amount: 1 }, { name: 'Mal', amount: 0 }], accountId: p.bank, receipt: photo('4') });
    assert.equal(invalid.status, 400);
    assert.equal(await Movement.countDocuments({ userId: p.userId }), 0);
  });

  it('asociación al plan: la respuesta nombra los planes enlazados a ese banco', async () => {
    const p = await person();
    await mongoose.connection.collection('pat_plans').insertOne({ userId: new mongoose.Types.ObjectId(p.userId), name: 'Colchón', kind: 'liquidez', linkedAccountIds: [new mongoose.Types.ObjectId(p.bank)] });
    const reply = await send(p.token, { name: 'Farmacia', amount: 10, accountId: p.bank, receipt: photo('5') });
    assert.deepEqual(reply.body.plans, ['Colchón']);
  });

  it('borrar o editar un gasto del tique mantiene el justificante coherente con el libro', async () => {
    const p = await person();
    const reply = await send(p.token, { lines: [{ name: 'A', amount: 10 }, { name: 'B', amount: 20 }], accountId: p.bank, receipt: photo('6') });
    const [first, second] = (reply.body.movements as string[]);
    await ledger.updateMovement(p.userId, first, { type: 'expense', date: '2026-12-01', amount: 12, currency: 'EUR', description: 'A corregido', accountId: p.bank, applyToBalances: true });
    let receipt = (await Receipt.findById(reply.body.receiptId).lean())!;
    assert.equal(receipt.lines.find((line) => line.movementId === first)!.amount, 12);
    assert.equal(await cashOf(p.bank), 68);
    await ledger.deleteMovement(p.userId, second);
    receipt = (await Receipt.findById(reply.body.receiptId).lean())!;
    assert.equal(receipt.lines.length, 1);
    assert.equal(await cashOf(p.bank), 88);
    await ledger.deleteMovement(p.userId, first);
    assert.equal(await Receipt.countDocuments({ userId: p.userId }), 0);
    assert.equal(await cashOf(p.bank), 100);
  });

  it('aislamiento: nadie carga en el banco de otro ni ve su justificante', async () => {
    const ana = await person();
    const luis = await person();
    const reply = await send(ana.token, { name: 'Cena', amount: 30, accountId: ana.bank, receipt: photo('7') });
    assert.equal((await send(luis.token, undefined, undefined, 'GET', `/api/plans/receipts/${String(reply.body.receiptId)}`)).status, 404);
    assert.equal((await send(ana.token, undefined, undefined, 'GET', `/api/plans/receipts/${String(reply.body.receiptId)}`)).status, 200);
    assert.equal((await send(luis.token, { name: 'X', amount: 5, accountId: ana.bank, receipt: photo('8') })).status, 404);
    assert.equal(await cashOf(ana.bank), 70);
  });
});
