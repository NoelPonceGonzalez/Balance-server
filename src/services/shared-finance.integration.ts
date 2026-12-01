/**
 * RF7 (3.G): finanzas compartidas. Gasto de reparto y cargo bancario juntos o ninguno; aceptación idempotente por
 * quien pagó; sin descuentos dobles con reintentos o pulsaciones simultáneas; extras con clave. MongoDB real en memoria.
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
const { Movement } = await import('../models/Movement.js');
const { Plan } = await import('../models/Plan.js');
const { Extra } = await import('../models/Extra.js');
const { Notification } = await import('../models/Notification.js');
const { signToken } = await import('../middleware/auth.js');

let server: Server;
let base = '';
let seq = 0;
const photo = (seed: string) => `data:image/jpeg;base64,${Buffer.from(`tique-${seed}`).toString('base64')}`;

async function send(token: string, method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, replayed: res.headers.get('Idempotent-Replayed') === 'true', body: (await res.json()) as Record<string, unknown> };
}
async function person(name: string, cash = 100, currency = 'EUR') {
  seq += 1;
  const user = await User.create({ email: `s${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency, balance: cash }))._id);
  return { userId, bank, name, token: signToken(userId, user.email) };
}
async function trip(owner: { userId: string; name: string }, ...others: { userId: string; name: string }[]) {
  const plan = await Plan.create({
    userId: owner.userId,
    name: 'Viaje',
    kind: 'gastos',
    members: [owner, ...others].map((m, i) => ({ userId: m.userId, name: m.name, color: ['#111111', '#222222', '#333333'][i] })),
  });
  return String(plan._id);
}
const cashOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const expensesOf = async (planId: string) => (await Plan.findById(planId).lean())!.tripExpenses;
const movesOf = async (userId: string) => Movement.countDocuments({ userId });

describe('RF7: finanzas compartidas', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/plans', (await import('../routes/plans.js')).default);
    app.use('/api/extras', (await import('../routes/extras.js')).default);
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

  it('tique pagado por mí: gasto y cargo juntos; repetir con la misma clave no resta dos veces', async () => {
    const a = await person('Ana');
    const b = await person('Bea');
    const planId = await trip(a, b);
    const body = { name: 'Cena', amount: 40, paidBy: a.userId, receipt: photo('1'), accountId: a.bank };
    const first = await send(a.token, 'POST', `/api/plans/${planId}/gasto`, body, 'gasto-1');
    assert.equal(first.status, 201);
    const again = await send(a.token, 'POST', `/api/plans/${planId}/gasto`, body, 'gasto-1');
    assert.equal(again.status, 201);
    assert.equal(again.replayed, true);
    assert.equal(await cashOf(a.bank), 60);
    assert.equal(await movesOf(a.userId), 1);
    const rows = await expensesOf(planId);
    assert.equal(rows.length, 1);
    assert.equal((rows[0] as { charge?: string }).charge, 'done');
  });

  it('pulsaciones simultáneas con la misma clave: un solo gasto y un solo cargo', async () => {
    const a = await person('Ana');
    const planId = await trip(a);
    const body = { name: 'Taxi', amount: 12.5, paidBy: a.userId, receipt: photo('2'), accountId: a.bank };
    const replies = await Promise.all([1, 2, 3].map(() => send(a.token, 'POST', `/api/plans/${planId}/gasto`, body, 'gasto-concurrente')));
    assert.ok(replies.every((r) => r.status === 201 || r.status === 409), JSON.stringify(replies.map((r) => r.status)));
    assert.equal((await expensesOf(planId)).length, 1);
    assert.equal(await cashOf(a.bank), 87.5);
    assert.equal(await movesOf(a.userId), 1);
  });

  it('rollback: si el cargo no se puede hacer (banco en dólares), el gasto tampoco queda en el reparto', async () => {
    const a = await person('Ana', 100, 'USD');
    const planId = await trip(a);
    const reply = await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Museo', amount: 15, paidBy: a.userId, receipt: photo('3'), accountId: a.bank }, 'gasto-usd');
    assert.equal(reply.status, 400);
    assert.equal((await expensesOf(planId)).length, 0);
    assert.equal(await movesOf(a.userId), 0);
    assert.equal(await cashOf(a.bank), 100);
  });

  it('la misma clave con otro gasto se rechaza (422) y no apunta nada', async () => {
    const a = await person('Ana');
    const planId = await trip(a);
    await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Café', amount: 3, paidBy: a.userId }, 'k');
    const misuse = await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Café', amount: 30, paidBy: a.userId }, 'k');
    assert.equal(misuse.status, 422);
    assert.equal((await expensesOf(planId)).length, 1);
  });

  it('tique pagado por otra persona: queda pendiente, se avisa una vez y su aceptación es idempotente', async () => {
    const a = await person('Ana');
    const b = await person('Bea');
    const planId = await trip(a, b);
    const body = { name: 'Hotel', amount: 80, paidBy: b.userId, receipt: photo('4') };
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/gasto`, body, 'hotel')).status, 201);
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/gasto`, body, 'hotel')).replayed, true);
    assert.equal(await Notification.countDocuments({ userId: b.userId }), 1, 'el reintento no repite el aviso');
    assert.equal(await movesOf(a.userId), 0, 'a quien lo apunta no se le resta nada');
    const expenseId = String((await expensesOf(planId))[0]._id);
    const path = `/api/plans/${planId}/gasto/${expenseId}/aceptar`;

    const intruder = await send(a.token, 'POST', path, { accountId: a.bank }, 'intruso');
    assert.equal(intruder.status, 403);
    const ok = await send(b.token, 'POST', path, { accountId: b.bank }, 'acepto');
    assert.equal(ok.status, 200);
    const replay = await send(b.token, 'POST', path, { accountId: b.bank }, 'acepto');
    assert.equal(replay.status, 200);
    assert.equal(replay.replayed, true);
    const other = await send(b.token, 'POST', path, { accountId: b.bank }, 'otra-clave');
    assert.equal(other.status, 400);
    assert.equal(other.body.code, 'already_applied');
    assert.equal(await cashOf(b.bank), 20);
    assert.equal(await movesOf(b.userId), 1);
  });

  it('dos aceptaciones simultáneas con claves distintas: un solo cargo', async () => {
    const a = await person('Ana');
    const b = await person('Bea');
    const planId = await trip(a, b);
    await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Tren', amount: 30, paidBy: b.userId, receipt: photo('5') }, 'tren');
    const expenseId = String((await expensesOf(planId))[0]._id);
    const path = `/api/plans/${planId}/gasto/${expenseId}/aceptar`;
    const replies = await Promise.all(['x1', 'x2', 'x3'].map((key) => send(b.token, 'POST', path, { accountId: b.bank }, key)));
    assert.equal(replies.filter((r) => r.status === 200).length, 1, JSON.stringify(replies.map((r) => [r.status, r.body.code])));
    assert.equal(await cashOf(b.bank), 70);
    assert.equal(await movesOf(b.userId), 1);
  });

  it('quitar un tique cargado devuelve el dinero y quita el gasto a la vez; repetir no devuelve dos veces', async () => {
    const a = await person('Ana');
    const b = await person('Bea');
    const planId = await trip(a, b);
    await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Cena', amount: 25, paidBy: a.userId, receipt: photo('6'), accountId: a.bank }, 'cena');
    const expenseId = String((await expensesOf(planId))[0]._id);
    const path = `/api/plans/${planId}/gasto/${expenseId}`;
    assert.equal((await send(b.token, 'DELETE', path, undefined, 'b-quita')).status, 400, 'solo quien pagó lo quita');
    assert.equal((await expensesOf(planId)).length, 1);
    const removed = await send(a.token, 'DELETE', path, undefined, 'a-quita');
    assert.equal(removed.status, 200);
    const replay = await send(a.token, 'DELETE', path, undefined, 'a-quita');
    assert.equal(replay.replayed, true);
    assert.equal(await cashOf(a.bank), 100);
    assert.equal(await movesOf(a.userId), 0);
    assert.equal((await expensesOf(planId)).length, 0);
  });

  it('un reparto cerrado no acepta gastos ni cargos', async () => {
    const a = await person('Ana');
    const planId = await trip(a);
    await Plan.updateOne({ _id: planId }, { $set: { tripStatus: 'settling' } });
    const reply = await send(a.token, 'POST', `/api/plans/${planId}/gasto`, { name: 'Tarde', amount: 9, paidBy: a.userId, receipt: photo('7'), accountId: a.bank }, 'tarde');
    assert.equal(reply.status, 400);
    assert.equal(await cashOf(a.bank), 100);
  });

  it('extras: guardar con la misma clave crea un solo objeto', async () => {
    const a = await person('Ana');
    const body = { place: 'objeto', name: 'Reloj', valueEur: 150, costEur: 150, imageUrl: '', boughtOn: '2026-11-30', track: false, counts: true, notes: '' };
    const replies = await Promise.all([1, 2].map(() => send(a.token, 'POST', '/api/extras', body, 'reloj')));
    assert.ok(replies.some((r) => r.status === 201), JSON.stringify(replies.map((r) => [r.status, r.body])));
    assert.equal((await send(a.token, 'POST', '/api/extras', body, 'reloj')).replayed, true);
    assert.equal(await Extra.countDocuments({ userId: a.userId }), 1);
  });
});
