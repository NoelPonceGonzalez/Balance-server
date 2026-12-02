/**
 * 5.G Together — con MongoDB real en memoria (base patrimonio_test; nunca producción). Datos sintéticos.
 * Reparto por importes y porcentajes (céntimos deterministas), edición, pago parcial sin doble cobro,
 * vista del grupo sin datos de otros, propuesta de simplificación que conserva saldos, presupuesto compartido,
 * contexto solo del creador, salida bloqueada con partes asignadas y avisos solo tras confirmar.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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
const { Plan } = await import('../models/Plan.js');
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
  return { status: res.status, replayed: res.headers.get('Idempotent-Replayed') === 'true', body: (await res.json()) as Record<string, any> };
}
async function person(name: string) {
  seq += 1;
  const user = await User.create({ email: `t${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 500 }))._id);
  return { userId, bank, name, token: signToken(userId, user.email) };
}
async function group(owner: { userId: string; name: string }, ...others: { userId: string; name: string }[]) {
  const day = new Date().toISOString().slice(0, 10);
  const plan = await Plan.create({
    userId: owner.userId, name: 'Casa', kind: 'gastos', joinCode: randomBytes(9).toString('base64url'),
    members: [owner, ...others].map((m, i) => ({ userId: m.userId, name: m.name, color: ['#111111', '#222222', '#333333'][i] })),
    tripExpenses: [], openingBalance: 0, startDate: day, targetAmount: 0, targetDate: day, monthlySavings: 0, linkedAccountIds: [],
  });
  return String(plan._id);
}

describe('5.G: Together', () => {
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

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  it('reparto por importes y porcentajes: partes exactas, edición y saldos', async () => {
    const [ana, bea, carl] = [await person('Ana'), await person('Bea'), await person('Carl')];
    const id = await group(ana, bea, carl);
    const bad = await send(ana.token, 'POST', `/api/plans/${id}/gasto`, { name: 'Luz', amount: 90, paidBy: ana.userId, split: { mode: 'amounts', values: { [ana.userId]: 50, [bea.userId]: 30 } } }, 'luz-mal');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_split');
    assert.equal((await send(ana.token, 'POST', `/api/plans/${id}/gasto`, { name: 'Luz', amount: 90, paidBy: ana.userId, split: { mode: 'amounts', values: { [ana.userId]: 50, [bea.userId]: 40 } } }, 'luz')).status, 201);
    assert.equal((await send(bea.token, 'POST', `/api/plans/${id}/gasto`, { name: 'Agua', amount: 10, paidBy: bea.userId, split: { mode: 'percent', values: { [ana.userId]: 33.33, [bea.userId]: 33.33, [carl.userId]: 33.34 } } }, 'agua')).status, 201);
    const plan = (await Plan.findById(id).lean())!;
    assert.deepEqual(plan.tripExpenses[1].shares!.map((s) => s.amount), [3.33, 3.33, 3.34]);
    const view = await send(carl.token, 'GET', `/api/plans/${id}/juntos`);
    assert.equal(view.status, 200);
    const by = Object.fromEntries((view.body.people as { name: string; share: number; net: number }[]).map((p) => [p.name, [p.share, p.net]]));
    assert.deepEqual(by, { Ana: [53.33, 36.67], Bea: [43.33, -33.33], Carl: [3.34, -3.34] });
    assert.equal(view.body.proposal.preservesNets, true);
    assert.equal(view.body.proposal.informative, true);
    // Editar el importe: los porcentajes se recalculan; los importes fijos que ya no suman se rechazan.
    const agua = String(plan.tripExpenses[1]._id);
    assert.equal((await send(bea.token, 'PATCH', `/api/plans/${id}/gasto/${agua}`, { name: 'Agua', amount: 20, paidBy: bea.userId }, 'agua-edit')).status, 200);
    // 20 € al 33,33 / 33,33 / 33,34 %: mayor resto, empate por orden del grupo → 6,67 / 6,66 / 6,67 (suman 20 €).
    assert.deepEqual((await Plan.findById(id).lean())!.tripExpenses[1].shares!.map((s) => s.amount), [6.67, 6.66, 6.67]);
    const luz = String(plan.tripExpenses[0]._id);
    const mismatch = await send(ana.token, 'PATCH', `/api/plans/${id}/gasto/${luz}`, { name: 'Luz', amount: 100, paidBy: ana.userId }, 'luz-edit');
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.code, 'split_mismatch');
    // Salir con una parte asignada se bloquea.
    const leave = await send(carl.token, 'DELETE', `/api/plans/${id}`);
    assert.equal(leave.status, 400);
    assert.equal(leave.body.code, 'leave_has_shares');
  });

  it('pago parcial: se separa, se confirma una vez y el resto sigue pendiente; avisos tras confirmar', async () => {
    const [ana, bea] = [await person('Ana'), await person('Bea')];
    const id = await group(ana, bea);
    await send(ana.token, 'POST', `/api/plans/${id}/gasto`, { name: 'Cena', amount: 100, paidBy: ana.userId }, 'cena');
    await send(ana.token, 'POST', `/api/plans/${id}/cerrar`);
    let plan = (await Plan.findById(id).lean())!;
    assert.equal(plan.settlements.length, 1);
    const sid = String(plan.settlements[0]._id);
    assert.equal(plan.settlements[0].amount, 50);
    const tooMuch = await send(bea.token, 'POST', `/api/plans/${id}/liquidacion/${sid}/pagado`, { amount: 60 }, 'pago-de-mas');
    assert.equal(tooMuch.status, 400);
    const before = await Notification.countDocuments({ userId: ana.userId });
    const first = await send(bea.token, 'POST', `/api/plans/${id}/liquidacion/${sid}/pagado`, { amount: 20 }, 'pago-parcial');
    assert.equal(first.status, 200);
    const again = await send(bea.token, 'POST', `/api/plans/${id}/liquidacion/${sid}/pagado`, { amount: 20 }, 'pago-parcial');
    assert.equal(again.replayed, true);
    plan = (await Plan.findById(id).lean())!;
    assert.deepEqual(plan.settlements.map((row) => [row.amount, row.status]), [[30, 'pending'], [20, 'awaiting_confirmation']]);
    assert.equal(await Notification.countDocuments({ userId: ana.userId }), before + 1);
    const partId = String(plan.settlements[1]._id);
    assert.equal((await send(ana.token, 'POST', `/api/plans/${id}/liquidacion/${partId}/recibido`, {}, 'recibido-parcial')).status, 200);
    plan = (await Plan.findById(id).lean())!;
    assert.equal(plan.tripStatus, 'settling');
    const view = await send(bea.token, 'GET', `/api/plans/${id}/juntos`);
    const me = (view.body.people as { name: string; paidOut: number; pendingOut: number }[]).find((p) => p.name === 'Bea')!;
    assert.deepEqual([me.paidOut, me.pendingOut], [20, 30]);
    // El resto completo cierra el grupo.
    assert.equal((await send(bea.token, 'POST', `/api/plans/${id}/liquidacion/${sid}/pagado`, {}, 'pago-resto')).status, 200);
    assert.equal((await send(ana.token, 'POST', `/api/plans/${id}/liquidacion/${sid}/recibido`, {}, 'recibido-resto')).body.status, 'done');
  });

  it('privacidad y permisos: sin bancos de otros, fuera del grupo 404, contexto solo del creador', async () => {
    const [ana, bea, eve] = [await person('Ana'), await person('Bea'), await person('Eve')];
    const id = await group(ana, bea);
    await send(ana.token, 'POST', `/api/plans/${id}/gasto`, { name: 'Súper', amount: 40, paidBy: ana.userId, category: 'Comida', receipt: `data:image/jpeg;base64,${Buffer.from('x').toString('base64')}`, accountId: ana.bank }, 'super');
    const list = await send(bea.token, 'GET', '/api/plans');
    const mine = (list.body.plans as { plan: { _id: string; tripExpenses: { chargeAccountId: unknown; chargeMovementId: string }[] } }[]).find((row) => row.plan._id === id)!;
    assert.equal(mine.plan.tripExpenses[0].chargeAccountId, null);
    assert.equal(mine.plan.tripExpenses[0].chargeMovementId, '');
    const asAna = (await send(ana.token, 'GET', '/api/plans')).body.plans as { plan: { _id: string; tripExpenses: { chargeAccountId: unknown }[] } }[];
    assert.equal(String(asAna.find((row) => row.plan._id === id)!.plan.tripExpenses[0].chargeAccountId), ana.bank);
    assert.equal((await send(eve.token, 'GET', `/api/plans/${id}/juntos`)).status, 404);
    assert.equal((await send(bea.token, 'PATCH', `/api/plans/${id}/juntos`, { context: 'home' })).status, 403);
    assert.equal((await send(ana.token, 'PATCH', `/api/plans/${id}/juntos`, { context: 'home', budgets: [{ category: 'Comida', amount: 30 }] })).status, 200);
    const view = await send(bea.token, 'GET', `/api/plans/${id}/juntos`);
    assert.equal(view.body.context, 'home');
    assert.deepEqual(view.body.budget.find((row: { category: string }) => row.category === 'Comida'), { category: 'Comida', budget: 30, confirmed: 40, pending: 0, left: -10, over: true });
    assert.ok(!JSON.stringify(view.body).includes(ana.bank));
  });
});
