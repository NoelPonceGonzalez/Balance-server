/**
 * B027 (cierre de la etapa 03): escrituras de planes que mueven dinero o compromisos. Las que no son idempotentes por
 * sí mismas llevan clave y transacción; las que sí lo son (mark, pot, editar tanda) se demuestran repitiéndolas.
 * MongoDB real en memoria.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';
import { testKey } from '../test/keys.ts';

await startTestDatabase();
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Movement } = await import('../models/Movement.js');
const { Plan } = await import('../models/Plan.js');
const { Quote } = await import('../models/Quote.js');
const { Notification } = await import('../models/Notification.js');
const { signToken } = await import('../middleware/auth.js');

let server: Server;
let base = '';
let seq = 0;

async function send(token: string, method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = testKey(key);
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, replayed: res.headers.get('Idempotent-Replayed') === 'true', body: (await res.json()) as Record<string, unknown> };
}
async function person(name = 'Ana') {
  seq += 1;
  const user = await User.create({ email: `p${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'P', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1000 }))._id);
  return { userId, bank, token: signToken(userId, user.email) };
}
const today = new Date().toISOString().slice(0, 10);
const inAYear = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
const savingsBody = (bank: string) => ({ name: 'Colchón', kind: 'liquidez', startDate: today, targetDate: inAYear, targetAmount: 5000, monthlySavings: 100, openingBalance: 0, linkedAccountIds: [bank] });
const planOf = async (id: string) => (await Plan.findById(id).lean())!;
const stateOf = async (id: string) => {
  const { updatedAt: _u, __v: _v, ...rest } = (await Plan.findById(id).lean()) as Record<string, unknown>;
  return JSON.stringify(rest);
};

describe('B027: planes con clave o idempotentes por sí mismos', () => {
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

  it('crear un plan: el reintento o el doble toque con la misma clave crea uno solo', async () => {
    const a = await person();
    const body = savingsBody(a.bank);
    const replies = await Promise.all([1, 2].map(() => send(a.token, 'POST', '/api/plans', body, 'crear-plan')));
    assert.ok(replies.some((reply) => reply.status === 201), JSON.stringify(replies.map((r) => [r.status, r.body.error])));
    const again = await send(a.token, 'POST', '/api/plans', body, 'crear-plan');
    assert.equal(again.replayed, true);
    assert.equal(await Plan.countDocuments({ userId: a.userId }), 1);
    const trip = { name: 'Viaje', kind: 'gastos', contributed: 0 };
    await send(a.token, 'POST', '/api/plans', trip, 'crear-viaje');
    await send(a.token, 'POST', '/api/plans', trip, 'crear-viaje');
    assert.equal(await Plan.countDocuments({ userId: a.userId, kind: 'gastos' }), 1);
  });

  it('fijos y extras: con la misma clave no se duplican; con otra, son otro apunte (legítimo)', async () => {
    const a = await person();
    const planId = String((await Plan.create({ userId: a.userId, ...savingsBody(a.bank) }))._id);
    const fixed = { name: 'Gimnasio', amount: 40, rhythm: 'month', dayOfMonth: 5, direction: 'out' };
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/fixed`, fixed, 'fijo-1')).status, 201);
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/fixed`, fixed, 'fijo-1')).replayed, true);
    assert.equal((await planOf(planId)).recurring.length, 1);
    await send(a.token, 'POST', `/api/plans/${planId}/fixed`, fixed, 'fijo-2');
    assert.equal((await planOf(planId)).recurring.length, 2, 'dos gimnasios a propósito: otra clave');
    const extra = { name: 'Regalo', amount: 60, date: today, direction: 'out' };
    await send(a.token, 'POST', `/api/plans/${planId}/extra`, extra, 'extra-1');
    await send(a.token, 'POST', `/api/plans/${planId}/extra`, extra, 'extra-1');
    assert.equal((await planOf(planId)).plannedExpenses.length, 1);
  });

  it('marcar una tanda como comprada: el reintento no pisa el precio con el de otro momento', async () => {
    const a = await person();
    const planId = String((await Plan.create({ userId: a.userId, name: 'DCA', kind: 'inversion', startDate: today, targetDate: inAYear, targetAmount: 0, monthlySavings: 0, openingBalance: 0, buys: [{ asset: 'bitcoin', amount: 100, date: today }] }))._id);
    const buyId = String((await planOf(planId)).buys![0]._id);
    const quote = { key: 'coingecko:bitcoin', source: 'coingecko', externalId: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', nativePrice: 50000, nativeCurrency: 'EUR', priceEur: 50000, changeLabel: '24 h', fetchedAt: new Date() };
    await Quote.create(quote);
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/compra`, { buyId, done: true }, 'compra-1')).status, 200);
    assert.equal((await planOf(planId)).buys![0].manualPrice, 50000);
    await Quote.updateOne({ key: quote.key }, { $set: { priceEur: 61000, fetchedAt: new Date() } });
    const retry = await send(a.token, 'POST', `/api/plans/${planId}/compra`, { buyId, done: true }, 'compra-1');
    assert.equal(retry.replayed, true);
    assert.equal((await planOf(planId)).buys![0].manualPrice, 50000, 'el reintento no cambia el precio guardado');
    assert.equal(await Movement.countDocuments({ userId: a.userId }), 0, 'marcar una tanda no inventa una compra');
  });

  it('editar una tanda es idempotente por sí mismo; quitarla con clave devuelve lo mismo al repetir', async () => {
    const a = await person();
    const planId = String((await Plan.create({ userId: a.userId, name: 'DCA', kind: 'inversion', startDate: today, targetDate: inAYear, targetAmount: 0, monthlySavings: 0, openingBalance: 0, buys: [{ asset: 'bitcoin', amount: 100, date: today }, { asset: 'bitcoin', amount: 100, date: inAYear }] }))._id);
    const [first, second] = (await planOf(planId)).buys!.map((buy) => String(buy._id));
    const change = { amount: 150, date: today };
    await send(a.token, 'PATCH', `/api/plans/${planId}/tanda/${first}`, change);
    const once = await stateOf(planId);
    await send(a.token, 'PATCH', `/api/plans/${planId}/tanda/${first}`, change);
    assert.equal(await stateOf(planId), once, 'mismo estado tras repetir');
    assert.equal((await send(a.token, 'DELETE', `/api/plans/${planId}/tanda/${second}`, undefined, 'quita-tanda')).status, 200);
    const retry = await send(a.token, 'DELETE', `/api/plans/${planId}/tanda/${second}`, undefined, 'quita-tanda');
    assert.equal(retry.status, 200);
    assert.equal(retry.replayed, true);
    assert.equal((await planOf(planId)).buys!.length, 1);
  });

  it('mark y pot son idempotentes por sí mismos: repetir deja el mismo estado y el mismo dinero', async () => {
    const a = await person();
    const planId = String((await Plan.create({ userId: a.userId, ...savingsBody(a.bank), recurring: [{ name: 'Luz', amount: 50, dayOfMonth: 1, direction: 'out' }] }))._id);
    const recurringId = String((await planOf(planId)).recurring[0]._id);
    const mark = { key: `recurring:${recurringId}:${today.slice(0, 8)}01`, paid: true };
    await send(a.token, 'POST', `/api/plans/${planId}/mark`, mark);
    const once = await stateOf(planId);
    const moves = await Movement.countDocuments({ userId: a.userId });
    const cash = (await Account.findById(a.bank).lean())!.balance;
    await send(a.token, 'POST', `/api/plans/${planId}/mark`, mark);
    assert.equal(await stateOf(planId), once);
    assert.equal(await Movement.countDocuments({ userId: a.userId }), moves, 'no se mueve dinero dos veces');
    assert.equal((await Account.findById(a.bank).lean())!.balance, cash);

    assert.equal((await send(a.token, 'POST', '/api/plans', { name: 'Viaje', kind: 'gastos', contributed: 0 }, 'viaje-pot')).status, 201);
    const tripId = String((await Plan.findOne({ userId: a.userId, kind: 'gastos' }))!._id);
    await send(a.token, 'PATCH', `/api/plans/${tripId}/pot`, { contributed: 80, pocket: 20 });
    const potOnce = await stateOf(tripId);
    await send(a.token, 'PATCH', `/api/plans/${tripId}/pot`, { contributed: 80, pocket: 20 });
    assert.equal(await stateOf(tripId), potOnce);
  });

  it('confirmar un fijo y apuntes: con clave, repetir devuelve lo mismo en vez de «ya confirmado» o «no está»', async () => {
    const a = await person();
    const planId = String((await Plan.create({ userId: a.userId, ...savingsBody(a.bank), plannedExpenses: [{ name: 'Seguro', amount: 300, date: today }] }))._id);
    const expenseId = String((await planOf(planId)).plannedExpenses[0]._id);
    const settle = { key: `expense:${expenseId}`, done: true, amount: 310 };
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/settle`, settle, 'confirma')).status, 200);
    const retry = await send(a.token, 'POST', `/api/plans/${planId}/settle`, settle, 'confirma');
    assert.equal(retry.status, 200);
    assert.equal(retry.replayed, true);
    assert.equal(((await planOf(planId)).settled || []).length, 1);
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/settle`, settle)).status, 400, 'sin clave, el estado sigue protegido');
    const remove = { key: `expense:${expenseId}`, remove: true };
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/entry`, remove, 'quita')).status, 200);
    assert.equal((await send(a.token, 'POST', `/api/plans/${planId}/entry`, remove, 'quita')).replayed, true);
  });

  it('liquidación: indicar el pago y confirmarlo con clave avisa una sola vez; sin clave, el estado impide repetir', async () => {
    const a = await person('Ana');
    const b = await person('Bea');
    const tripId = String((await Plan.create({
      userId: a.userId, name: 'Viaje', kind: 'gastos', joinCode: `codigo${seq}xyz`, startDate: today, targetDate: today, targetAmount: 0, monthlySavings: 0, openingBalance: 0,
      members: [{ userId: a.userId, name: 'Ana', color: '#111111' }, { userId: b.userId, name: 'Bea', color: '#222222' }],
      tripStatus: 'settling',
      settlements: [{ fromId: b.userId, toId: a.userId, amount: 20, status: 'pending' }],
    }))._id);
    const sid = String((await planOf(tripId)).settlements[0]._id);
    const paid = `/api/plans/${tripId}/liquidacion/${sid}/pagado`;
    assert.equal((await send(b.token, 'POST', paid, {}, 'pagado')).status, 200);
    assert.equal((await send(b.token, 'POST', paid, {}, 'pagado')).replayed, true);
    assert.equal(await Notification.countDocuments({ userId: a.userId }), 1, 'un solo aviso');
    assert.equal((await send(b.token, 'POST', paid, {})).status, 400, 'sin clave: ya está indicado');
    const got = `/api/plans/${tripId}/liquidacion/${sid}/recibido`;
    const confirmed = await send(a.token, 'POST', got, {}, 'recibido');
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.status, 'done');
    assert.equal((await send(a.token, 'POST', got, {}, 'recibido')).body.status, 'done');
    assert.equal(await Notification.countDocuments({ userId: b.userId }), 1);
    const settlement = (await planOf(tripId)).settlements[0];
    assert.equal(settlement.status, 'confirmed');
    assert.equal(settlement.events.filter((event) => event.action === 'confirmed').length, 1);
    assert.equal(await Movement.countDocuments({}), 0, 'la liquidación no mueve el libro: los pagos son entre personas');
  });
});
