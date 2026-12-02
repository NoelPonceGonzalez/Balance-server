/**
 * 5.D — Financial Planning con MongoDB real en memoria (patrimonio_test; nunca producción). Objetivos sobre los planes
 * de siempre: acumulado real, reservas, fondo de emergencia, calendario, simulación sin escrituras y aislamiento.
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
const { Movement } = await import('../models/Movement.js');
const { Plan } = await import('../models/Plan.js');
const { signToken } = await import('../middleware/auth.js');
const planningRoutes = (await import('../routes/planning.js')).default;
const financeRoutes = (await import('../routes/finance.js')).default;
const { todayKey } = await import('../domain/finance.js');

let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `p${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}
async function call(token: string, method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const goalPlan = (userId: string, extra: Record<string, unknown> = {}) => Plan.create({
  userId, name: 'Coche', kind: 'patrimonio', openingBalance: 0, startDate: '2026-01-01', targetAmount: 10_000, targetDate: '2028-01-01', monthlySavings: 400, ...extra,
});

describe('5.D: Financial Planning', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/planning', planningRoutes);
    app.use('/api/finance', financeRoutes);
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof HttpError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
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

  it('acumulado real de la cuenta vinculada, aportado y previsto separados, reservas y sin crear dinero', async () => {
    const { userId, token } = await person();
    const savings = String((await Account.create({ userId, name: 'Ahorro', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 3_000 }))._id);
    await Account.create({ userId, name: 'Nómina', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_500 });
    await goalPlan(userId, { linkedAccountIds: [savings], savingsDay: 1, savingsPaid: ['2026-02-01', '2026-03-01'], goalType: 'vehicle' });
    await goalPlan(userId, { name: 'Viaje', targetAmount: 2_000, linkedAccountIds: [savings], goalType: 'travel', monthlySavings: 0 });
    const { status, body } = await call(token, 'GET', '/api/planning');
    assert.equal(status, 200);
    const car = body.goals.find((goal: { name: string }) => goal.name === 'Coche');
    assert.equal(car.accumulated, 3_000);
    assert.equal(car.accumulatedSource, 'accounts');
    assert.equal(car.contributedConfirmed, 800);
    assert.ok(car.contributionsExpected > 0);
    assert.equal(car.progress.remaining, 7_000);
    const travel = body.goals.find((goal: { name: string }) => goal.name === 'Viaje');
    assert.equal(travel.progress.state, 'reached');
    assert.deepEqual(body.reserves.shared, ['Ahorro']);
    assert.equal(body.reserves.rows[0].over, true);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });

  it('fondo de emergencia: sin historial pide cifra; con meses esenciales calcula cobertura', async () => {
    const { userId, token } = await person();
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 2_000 }))._id);
    await goalPlan(userId, { name: 'Colchón', goalType: 'emergency', emergencyMonths: 6, targetAmount: 0, linkedAccountIds: [bank] });
    let view = (await call(token, 'GET', '/api/planning')).body.emergency[0];
    assert.deepEqual([view.enoughData, view.target], [false, null]);
    const today = todayKey('Europe/Madrid');
    const [y, m] = today.split('-').map(Number);
    for (let back = 1; back <= 3; back += 1) {
      const index = y * 12 + (m - 1) - back;
      const date = `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-10`;
      await Movement.create({ userId, type: 'expense', date, amount: 500, currency: 'EUR', category: 'Vivienda', description: `alquiler ${back}`, accountId: bank, applyToBalances: false });
      await Movement.create({ userId, type: 'expense', date, amount: 200, currency: 'EUR', category: 'Ocio', description: `ocio ${back}`, accountId: bank, applyToBalances: false });
    }
    view = (await call(token, 'GET', '/api/planning')).body.emergency[0];
    assert.equal(view.enoughData, true);
    // Solo lo esencial (Vivienda): 500 al mes × 6.
    assert.equal(view.essentialMonthly, 500);
    assert.equal(view.target, 3_000);
    assert.equal(view.coverageMonths, 4);
  });

  it('calendario: aportaciones y fecha objetivo en el mismo calendario; la simulación no escribe', async () => {
    const { userId, token } = await person();
    const today = todayKey('Europe/Madrid');
    const plan = await goalPlan(userId, { savingsDay: 31, targetDate: today });
    const from = `${today.slice(0, 7)}-01`;
    const events = (await call(token, 'GET', `/api/finance/calendar?from=${from}&to=${today}`)).body.events;
    assert.ok(events.some((row: { source: string }) => row.source === 'goal-target'));
    const before = JSON.stringify(await Plan.findById(plan._id).lean());
    const sim = await call(token, 'POST', '/api/planning/simulate', { remaining: 6_000, today, monthly: 400, targetDate: '2028-01-01', extra: 1_000, annualReturn: 0.03 });
    assert.equal(sim.status, 200);
    assert.ok(sim.body.scenarios.some((row: { simulation: boolean }) => row.simulation));
    assert.equal(JSON.stringify(await Plan.findById(plan._id).lean()), before);
    const bad = await call(token, 'POST', '/api/planning/simulate', { remaining: 6_000, today, monthly: 400, targetDate: '2028-01-01', annualReturn: 3 });
    assert.equal(bad.status, 400);
  });

  it('editar el objetivo con clave; nadie toca el de otro', async () => {
    const me = await person();
    const other = await person();
    const plan = await goalPlan(me.userId);
    const ok = await call(me.token, 'PATCH', `/api/planning/goals/${String(plan._id)}`, { goalType: 'home', goalPriority: 2, goalStatus: 'paused' }, testKey(`goal-${seq}`));
    assert.equal(ok.status, 200);
    const saved = (await Plan.findById(plan._id).lean())!;
    assert.deepEqual([saved.goalType, saved.goalPriority, saved.goalStatus], ['home', 2, 'paused']);
    assert.equal((await call(other.token, 'PATCH', `/api/planning/goals/${String(plan._id)}`, { goalStatus: 'archived' }, testKey(`goal2-${seq}`))).status, 404);
    assert.equal(((await call(other.token, 'GET', '/api/planning')).body.goals as unknown[]).length, 0);
    assert.equal((await call(me.token, 'PATCH', `/api/planning/goals/${String(plan._id)}`, { goalPriority: 9 }, testKey(`goal3-${seq}`))).status, 400);
  });
});
