/**
 * 5.C — Personal Finance con MongoDB real en memoria. Base patrimonio_test; nunca producción.
 * Mes completo con todos los tipos de movimiento, presupuestos (excedido, vacío, cambio desde un mes, duplicado),
 * categoría archivada, suscripción prevista, omitida y confirmada, idempotencia y aislamiento entre usuarios.
 */
import { after, before, describe, it } from 'node:test';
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
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { Plan } = await import('../models/Plan.js');
const { signToken } = await import('../middleware/auth.js');
const financeRoutes = (await import('../routes/finance.js')).default;
const ledger = await import('./ledger.js');
const { Notification } = await import('../models/Notification.js');
const { remindDuePayments } = await import('./plan-reminders.js');
const { todayKey } = await import('../domain/finance.js');

type Input = Parameters<typeof ledger.createMovement>[1];
let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `f${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

type Call = { status: number; body: Record<string, any>; replayed: boolean };
async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Call> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

const move = (accountId: string, type: Input['type'], amount: number, date: string, extra: Partial<Input> = {}): Input => ({
  type, date, amount, currency: 'EUR', description: `${type} ${amount} ${date} ${Math.random()}`, accountId, applyToBalances: true, confirmDuplicate: true, ...extra,
});

describe('5.C: Personal Finance', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/finance', financeRoutes);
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

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  it('un mes con todo: solo cuenta como consumo y renta lo que lo es, sin contar dos veces', async () => {
    const { userId, token } = await person();
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 5_000 }))._id);
    const savings = String((await Account.create({ userId, name: 'Ahorro', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 0 }))._id);
    const broker = String((await Account.create({ userId, name: 'Bróker', platform: 'Prueba', kind: 'broker', tracking: 'positions', currency: 'EUR', balance: 0 }))._id);
    const etf = String((await Holding.create({ userId, accountId: broker, name: 'ETF', assetClass: 'etf', currency: 'EUR', quantity: 0, unitMarketValue: 10 }))._id);
    await ledger.createMovement(userId, move(bank, 'income', 2_000, '2026-10-01', { category: 'Nómina' }));
    await ledger.createMovement(userId, move(bank, 'expense', 60, '2026-10-03', { category: 'Supermercado' }));
    await ledger.createMovement(userId, move(bank, 'expense', 240, '2026-10-31', { category: 'Alimentación', period: { kind: 'month', from: '2026-10-01', to: '2026-10-31' } }));
    await ledger.createMovement(userId, move(bank, 'income', 20, '2026-10-14', { category: 'Devolución · Alimentación' }));
    await ledger.createMovement(userId, move(bank, 'transfer', 500, '2026-10-05', { counterAccountId: savings }));
    await ledger.createMovement(userId, move(bank, 'transfer', 300, '2026-10-06', { counterAccountId: broker }));
    await ledger.createMovement(userId, move(broker, 'buy', 300, '2026-10-07', { holdingId: etf, quantity: 30 }));
    await ledger.createMovement(userId, move(bank, 'adjustment', 15, '2026-10-08', { direction: 'in' }));
    await ledger.createMovement(userId, move(bank, 'expense', 350, '2026-10-25', { category: 'Amortización hipoteca' }));
    const { status, body } = await call(token, 'GET', '/api/finance/overview?month=2026-10');
    assert.equal(status, 200);
    const s = body.summary;
    assert.equal(s.income, 2_000);
    assert.equal(s.expenses, 300);
    assert.equal(s.refunds, 20);
    assert.equal(s.spending, 280);
    assert.equal(s.savings, 1_720);
    assert.equal(s.invested, 300);
    assert.equal(s.financing, 350);
    assert.equal(s.internal.count, 1);
    assert.equal(s.adjustments.count, 1);
    assert.equal(body.grouped.length, 1);
    assert.equal(body.comparison.basis, 'full');
    assert.equal(body.evolution.length, 12);
  });

  it('presupuestos: excedido, sin gastos, duplicado rechazado, cambio desde un mes y clave repetida', async () => {
    const { userId, token } = await person();
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
    await ledger.createMovement(userId, move(bank, 'expense', 130, '2026-10-10', { category: 'Ocio' }));
    const key = testKey(`budget-${seq}`);
    const made = await call(token, 'POST', '/api/finance/budgets', { category: 'Ocio', amount: 100, from: '2026-09' }, key);
    const again = await call(token, 'POST', '/api/finance/budgets', { category: 'Ocio', amount: 100, from: '2026-09' }, key);
    assert.equal(made.status, 201);
    assert.equal(again.replayed, true);
    const clash = await call(token, 'POST', '/api/finance/budgets', { category: 'ocio', amount: 50, from: '2026-11' }, testKey(`budget2-${seq}`));
    assert.equal(clash.status, 409);
    await call(token, 'POST', '/api/finance/budgets', { category: 'Viajes', amount: 300, from: '2026-10' }, testKey(`budget3-${seq}`));
    const october = (await call(token, 'GET', '/api/finance/budgets?month=2026-10')).body.budgets;
    const ocio = october.find((row: { category: string }) => row.category === 'Ocio');
    assert.deepEqual([ocio.spent, ocio.over, ocio.overBy], [130, true, 30]);
    const viajes = october.find((row: { category: string }) => row.category === 'Viajes');
    assert.deepEqual([viajes.spent, viajes.over], [0, false]);
    const changed = await call(token, 'PATCH', `/api/finance/budgets/${String(made.body.id)}`, { amount: 150, fromMonth: '2026-11' }, testKey(`budget4-${seq}`));
    assert.equal(changed.status, 200);
    assert.equal((await call(token, 'GET', '/api/finance/budgets?month=2026-10')).body.budgets.find((row: { category: string }) => row.category === 'Ocio').amount, 100);
    assert.equal((await call(token, 'GET', '/api/finance/budgets?month=2026-11')).body.budgets.find((row: { category: string }) => row.category === 'Ocio').amount, 150);
    assert.equal(await Movement.countDocuments({ userId }), 1);
  });

  it('categoría archivada conserva su historial y no se duplica', async () => {
    const { userId, token } = await person();
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
    await ledger.createMovement(userId, move(bank, 'expense', 40, '2026-10-10', { category: 'Gimnasio' }));
    assert.equal((await call(token, 'POST', '/api/finance/categories', { name: 'Gimnasio', parent: 'Salud' }, testKey(`cat-${seq}`))).status, 200);
    assert.equal((await call(token, 'POST', '/api/finance/categories', { name: 'gimnasio ', archived: true }, testKey(`cat2-${seq}`))).status, 200);
    const list = (await call(token, 'GET', '/api/finance/categories')).body.categories.filter((row: { name: string }) => row.name.toLowerCase().trim() === 'gimnasio');
    assert.equal(list.length, 1);
    assert.equal(list[0].archived, true);
    const october = (await call(token, 'GET', '/api/finance/overview?month=2026-10')).body.summary;
    assert.equal(october.byCategory.find((row: { label: string }) => row.label === 'Salud').eur, 40);
    const nested = await call(token, 'POST', '/api/finance/categories', { name: 'Salud', parent: 'Gimnasio' }, testKey(`cat3-${seq}`));
    assert.equal(nested.status, 400);
  });

  it('suscripción: prevista, omitida, confirmada y cancelada sin crear movimientos', async () => {
    const { userId, token } = await person();
    const plan = await Plan.create({
      userId, name: 'Casa', kind: 'liquidez', openingBalance: 0, startDate: '2026-01-01', targetAmount: 0, targetDate: '2027-01-01', monthlySavings: 0,
      recurring: [{ name: 'Streaming', amount: 12.99, dayOfMonth: 5, direction: 'out', paidDates: ['2026-10-05'] }],
    });
    const itemId = String(plan.recurring[0]._id);
    const tag = await call(token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId, action: 'tag', category: 'Suscripciones', subscription: true }, testKey(`sub-${seq}`));
    assert.equal(tag.status, 200);
    await call(token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId, action: 'skip', date: '2026-09-05' }, testKey(`sub2-${seq}`));
    const calendar = (await call(token, 'GET', '/api/finance/calendar?from=2026-09-01&to=2026-11-30')).body.events;
    assert.deepEqual(calendar.map((row: { date: string; status: string }) => [row.date, row.status]).slice(0, 2), [['2026-09-05', 'skipped'], ['2026-10-05', 'confirmed']]);
    const fixed = (await call(token, 'GET', '/api/finance/fixed')).body;
    assert.equal(fixed.subscriptions.items.length, 1);
    assert.equal(fixed.subscriptions.annualEstimate, 155.88);
    await call(token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId, action: 'cancel', date: '2026-11-01' }, testKey(`sub3-${seq}`));
    const after = (await call(token, 'GET', '/api/finance/calendar?from=2026-11-01&to=2026-11-30')).body.events;
    assert.equal(after[0].status, 'cancelled');
    assert.equal(await Movement.countDocuments({ userId }), 0);
    // Editar el plan después no borra la categoría ni el estado (van aparte).
    await Plan.updateOne({ _id: plan._id }, { $set: { 'recurring.0.amount': 13.99 } });
    assert.equal((await call(token, 'GET', '/api/finance/fixed')).body.fixed[0].category, 'Suscripciones');
  });

  it('fijo cancelado u omitido: ni recordatorio ni previsión lo tratan como activo (2.2)', async () => {
    const { userId, token } = await person();
    const today = todayKey('Europe/Madrid');
    const day = Number(today.slice(8, 10));
    const plan = await Plan.create({
      userId, name: 'Casa', kind: 'liquidez', openingBalance: 0, startDate: '2026-01-01', targetAmount: 0, targetDate: '2027-12-31', monthlySavings: 0,
      recurring: [{ name: 'Seguro', amount: 30, dayOfMonth: day }, { name: 'Gimnasio', amount: 40, dayOfMonth: day }],
    });
    const [seguro, gym] = plan.recurring.map((row) => String(row._id));
    await call(token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId: seguro, action: 'cancel', date: today }, testKey(`c22-${seq}`));
    await call(token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId: gym, action: 'tag', subscription: true }, testKey(`c22b-${seq}`));
    await remindDuePayments(userId);
    assert.equal(await Notification.countDocuments({ userId, quoteKey: new RegExp(seguro) }), 0);
    assert.equal(await Notification.countDocuments({ userId, quoteKey: new RegExp(gym) }), 1);
    const fixed = (await call(token, 'GET', '/api/finance/fixed')).body.fixed;
    assert.equal(fixed.find((row: { id: string }) => row.id === seguro).status, 'cancelled');
    // Editar el plan (como hace la pantalla de Planes) no borra el estado.
    await Plan.updateOne({ _id: plan._id }, { $set: { name: 'Casa nueva', recurring: plan.recurring.map((row) => ({ _id: row._id, name: row.name, amount: row.amount, dayOfMonth: row.dayOfMonth })) } });
    assert.equal((await Plan.findById(plan._id).lean())!.fixedState.length, 2);
  });

  it('aislamiento: nadie ve ni toca lo de otro', async () => {
    const me = await person();
    const other = await person();
    const bank = String((await Account.create({ userId: me.userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
    await ledger.createMovement(me.userId, move(bank, 'expense', 99, '2026-10-10', { category: 'Ocio' }));
    const made = await call(me.token, 'POST', '/api/finance/budgets', { category: 'Ocio', amount: 10, from: '2026-10' }, testKey(`iso-${seq}`));
    const theirs = (await call(other.token, 'GET', '/api/finance/overview?month=2026-10')).body.summary;
    assert.equal(theirs.spending, 0);
    assert.equal((await call(other.token, 'GET', '/api/finance/budgets?month=2026-10')).body.budgets.length, 0);
    assert.equal((await call(other.token, 'PATCH', `/api/finance/budgets/${String(made.body.id)}`, { amount: 1 }, testKey(`iso2-${seq}`))).status, 404);
    const plan = await Plan.create({ userId: me.userId, name: 'Mío', kind: 'liquidez', openingBalance: 0, startDate: '2026-01-01', targetAmount: 0, targetDate: '2027-01-01', monthlySavings: 0, recurring: [{ name: 'Gym', amount: 30, dayOfMonth: 1 }] });
    const steal = await call(other.token, 'POST', '/api/finance/fixed/state', { planId: String(plan._id), kind: 'recurring', itemId: String(plan.recurring[0]._id), action: 'cancel' }, testKey(`iso3-${seq}`));
    assert.equal(steal.status, 404);
  });
});
