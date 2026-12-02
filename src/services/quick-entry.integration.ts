/**
 * 5.H — Entrada rápida con MongoDB real en memoria (replica set, transacciones). Base patrimonio_test; nunca producción.
 * Comprueba que el gasto o ingreso agrupado es un movimiento normal del libro (una sola fecha contable, saldo movido
 * una vez), que el periodo se valida, que editar desde la hoja normal lo conserva, que la clave de idempotencia
 * evita el doble apunte, que el aviso de solape solo lee y que cada usuario ve solo lo suyo.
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
const { signToken } = await import('../middleware/auth.js');
const movementRoutes = (await import('../routes/movements.js')).default;
const accountRoutes = (await import('../routes/accounts.js')).default;

let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `q${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

async function bank(userId: string, balance: number, extra: Record<string, unknown> = {}) {
  const account = await Account.create({ userId, name: `Banco ${seq}`, platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance, ...extra });
  return String(account._id);
}

const balanceOf = async (id: string) => (await Account.findById(id).lean())!.balance;

type Call = { status: number; body: Record<string, unknown>; replayed: boolean };

async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Call> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

const WEEK = { kind: 'week', from: '2026-11-23', to: '2026-11-29' };
const MONTH = { kind: 'month', from: '2026-11-01', to: '2026-11-30' };

function grouped(accountId: string, amount: number, extra: Record<string, unknown> = {}) {
  return { type: 'expense', date: '2026-11-29', amount, currency: 'EUR', category: 'Supermercado', description: 'Compra de la semana', accountId, applyToBalances: true, period: WEEK, ...extra };
}

describe('5.H: entrada rápida y movimientos agrupados', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/movements', movementRoutes);
    app.use('/api/accounts', accountRoutes);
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

  it('un gasto agrupado es un solo movimiento con una fecha contable y mueve el saldo una vez', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 500);
    const made = await call(token, 'POST', '/api/movements', grouped(a, 82.4), testKey(`agrupado-${seq}`));
    assert.equal(made.status, 201);
    assert.equal(await balanceOf(a), 417.6);
    const rows = await Movement.find({ userId }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, '2026-11-29');
    assert.deepEqual({ ...rows[0].period }, WEEK);
    const listed = await call(token, 'GET', '/api/movements?from=2026-11-01&to=2026-11-30');
    assert.equal((listed.body.movements as unknown[]).length, 1);
  });

  it('doble envío y reintento con la misma clave: un solo apunte', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 300);
    const key = testKey(`doble-${seq}`);
    const [one, two] = await Promise.all([
      call(token, 'POST', '/api/movements', grouped(a, 50), key),
      call(token, 'POST', '/api/movements', grouped(a, 50), key),
    ]);
    const statuses = [one.status, two.status].sort();
    assert.ok(statuses.every((status) => status === 201 || status === 409), `estados ${statuses}`);
    const retry = await call(token, 'POST', '/api/movements', grouped(a, 50), key);
    assert.equal(retry.status, 201);
    assert.equal(retry.replayed, true);
    assert.equal(await Movement.countDocuments({ userId }), 1);
    assert.equal(await balanceOf(a), 250);
  });

  it('repetir (plantilla) es una intención nueva: el duplicado exacto avisa y solo se apunta si se confirma', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 300);
    assert.equal((await call(token, 'POST', '/api/movements', grouped(a, 40), testKey(`rep-1-${seq}`))).status, 201);
    const again = await call(token, 'POST', '/api/movements', grouped(a, 40), testKey(`rep-2-${seq}`));
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'duplicate');
    assert.equal(await Movement.countDocuments({ userId }), 1);
    assert.equal(await balanceOf(a), 260);
    // Otra semana, otra fecha contable: repetición legítima.
    const next = await call(token, 'POST', '/api/movements', grouped(a, 40, { date: '2026-12-06', period: { kind: 'week', from: '2026-11-30', to: '2026-12-06' } }), testKey(`rep-3-${seq}`));
    assert.equal(next.status, 201);
    const confirmed = await call(token, 'POST', '/api/movements', grouped(a, 40, { confirmDuplicate: true }), testKey(`rep-4-${seq}`));
    assert.equal(confirmed.status, 201);
    assert.equal(await Movement.countDocuments({ userId }), 3);
    assert.equal(await balanceOf(a), 180);
  });

  it('periodos e importes no válidos no apuntan nada', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 100);
    const cases: Record<string, unknown>[] = [
      grouped(a, 10, { period: { kind: 'week', from: '2026-11-23', to: '2026-11-28' } }),
      grouped(a, 10, { period: { kind: 'month', from: '2026-11-02', to: '2026-11-30' } }),
      grouped(a, 10, { period: { kind: 'custom', from: '2025-01-01', to: '2026-11-30' } }),
      grouped(a, 10, { period: { kind: 'custom', from: '2026-11-30', to: '2026-11-01' } }),
      grouped(a, 10, { period: { kind: 'year', from: '2026-01-01', to: '2026-12-31' } }),
      grouped(a, 10, { period: { kind: 'week', from: '2026-11-31', to: '2026-12-06' } }),
      grouped(a, 10, { date: '2026-11-20' }),
      grouped(a, 10, { period: 'semana' }),
      { ...grouped(a, 10), type: 'transfer', counterAccountId: a },
      grouped(a, 0),
      grouped(a, -5),
      grouped(a, 'diez' as unknown as number),
    ];
    for (const [index, body] of cases.entries()) {
      const res = await call(token, 'POST', '/api/movements', body, testKey(`mal-${index}-${seq}`));
      assert.equal(res.status, 400, `caso ${index}: ${JSON.stringify(res.body)}`);
    }
    assert.equal(await Movement.countDocuments({ userId }), 0);
    assert.equal(await balanceOf(a), 100);
  });

  it('editar desde la hoja normal conserva el periodo; enviarlo vacío lo quita; borrar deja el saldo como estaba', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 200);
    const made = await call(token, 'POST', '/api/movements', grouped(a, 60), testKey(`edit-1-${seq}`));
    const id = String(made.body.id);
    const { period: _period, ...withoutPeriod } = grouped(a, 75);
    const edited = await call(token, 'PATCH', `/api/movements/${id}`, withoutPeriod, testKey(`edit-2-${seq}`));
    assert.equal(edited.status, 200);
    assert.equal(await balanceOf(a), 125);
    assert.deepEqual({ ...(await Movement.findById(id).lean())!.period }, WEEK);
    // Mover la fecha contable antes del periodo no se acepta y no cambia nada.
    const early = await call(token, 'PATCH', `/api/movements/${id}`, { ...withoutPeriod, date: '2026-11-01' }, testKey(`edit-3-${seq}`));
    assert.equal(early.status, 400);
    assert.equal(await balanceOf(a), 125);
    const cleared = await call(token, 'PATCH', `/api/movements/${id}`, { ...withoutPeriod, period: null }, testKey(`edit-4-${seq}`));
    assert.equal(cleared.status, 200);
    assert.equal((await Movement.findById(id).lean())!.period?.kind, undefined);
    const removed = await call(token, 'DELETE', `/api/movements/${id}`, undefined, testKey(`edit-5-${seq}`));
    assert.equal(removed.status, 200);
    assert.equal(await balanceOf(a), 200);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });

  it('convertir un agrupado en traspaso quita el periodo (ya no resume nada)', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 200);
    const b = await bank(userId, 0);
    const made = await call(token, 'POST', '/api/movements', grouped(a, 30), testKey(`tras-1-${seq}`));
    const id = String(made.body.id);
    const res = await call(token, 'PATCH', `/api/movements/${id}`, { type: 'transfer', date: '2026-11-29', amount: 30, currency: 'EUR', accountId: a, counterAccountId: b, applyToBalances: true }, testKey(`tras-2-${seq}`));
    assert.equal(res.status, 200);
    assert.equal((await Movement.findById(id).lean())!.period?.kind, undefined);
    assert.equal(await balanceOf(a), 170);
    assert.equal(await balanceOf(b), 30);
  });

  it('aviso de solape: solo lee, distingue agrupados y sueltos, y no mira otras cuentas, categorías ni usuarios', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 1000);
    const other = await bank(userId, 1000);
    await call(token, 'POST', '/api/movements', grouped(a, 80), testKey(`sol-1-${seq}`));
    await call(token, 'POST', '/api/movements', { type: 'expense', date: '2026-11-10', amount: 12.5, currency: 'EUR', category: 'supermercado', description: 'Pan', accountId: a, applyToBalances: true }, testKey(`sol-2-${seq}`));
    await call(token, 'POST', '/api/movements', { type: 'expense', date: '2026-11-12', amount: 20, currency: 'EUR', category: 'Gasolina', description: 'Repostaje', accountId: a, applyToBalances: true }, testKey(`sol-3-${seq}`));
    await call(token, 'POST', '/api/movements', grouped(other, 50), testKey(`sol-4-${seq}`));
    const stranger = await person();
    const theirs = await bank(stranger.userId, 1000);
    await call(stranger.token, 'POST', '/api/movements', grouped(theirs, 99), testKey(`sol-5-${seq}`));

    const before = await Movement.countDocuments({});
    const balance = await balanceOf(a);
    const q = new URLSearchParams({ accountId: a, type: 'expense', category: 'Supermercado', from: MONTH.from, to: MONTH.to });
    const res = await call(token, 'GET', `/api/movements/overlap?${q}`);
    assert.equal(res.status, 200);
    const groupedRows = res.body.grouped as { amount: number; period: { from: string } }[];
    assert.equal(groupedRows.length, 1);
    assert.equal(groupedRows[0].amount, 80);
    const single = res.body.single as { count: number; total: number };
    assert.deepEqual({ count: single.count, total: single.total }, { count: 1, total: 12.5 });
    assert.equal(await Movement.countDocuments({}), before);
    assert.equal(await balanceOf(a), balance);

    // Excluyendo el propio movimiento (al editar) no se avisa de sí mismo.
    const own = String((await Movement.findOne({ userId, accountId: a, 'period.kind': 'week' }).lean())!._id);
    const self = await call(token, 'GET', `/api/movements/overlap?${new URLSearchParams({ accountId: a, type: 'expense', category: 'Supermercado', from: WEEK.from, to: WEEK.to, excludeId: own })}`);
    assert.equal((self.body.grouped as unknown[]).length, 0);

    // El extraño no ve nada de esta cuenta.
    const peek = await call(stranger.token, 'GET', `/api/movements/overlap?${q}`);
    assert.equal(peek.status, 200);
    assert.equal((peek.body.grouped as unknown[]).length, 0);
    assert.equal((peek.body.single as { count: number }).count, 0);

    const bad = await call(token, 'GET', `/api/movements/overlap?${new URLSearchParams({ accountId: a, type: 'transfer', from: MONTH.from, to: MONTH.to })}`);
    assert.equal(bad.status, 400);
  });

  it('no se apunta en la cuenta de otro usuario ni en una archivada', async () => {
    const { userId, token } = await person();
    const archived = await bank(userId, 100, { archived: true });
    const stranger = await person();
    const theirs = await bank(stranger.userId, 100);
    const onArchived = await call(token, 'POST', '/api/movements', grouped(archived, 10), testKey(`arch-${seq}`));
    assert.ok(onArchived.status >= 400 && onArchived.status < 500, JSON.stringify(onArchived.body));
    const onTheirs = await call(token, 'POST', '/api/movements', grouped(theirs, 10), testKey(`ajena-${seq}`));
    assert.ok(onTheirs.status >= 400 && onTheirs.status < 500, JSON.stringify(onTheirs.body));
    assert.equal(await Movement.countDocuments({}), await Movement.countDocuments({ userId: { $nin: [userId, stranger.userId] } }));
    assert.equal(await balanceOf(archived), 100);
    assert.equal(await balanceOf(theirs), 100);
  });

  it('significado explícito (2.1): se corrige sin tocar importes ni saldos, solo si encaja y solo lo propio', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 1_000);
    const made = await call(token, 'POST', '/api/movements', { type: 'expense', date: '2026-11-10', amount: 300, currency: 'EUR', category: 'Hipoteca', description: 'Cuota', accountId: a, applyToBalances: true, flowKind: 'debt_principal' }, testKey(`fk1-${seq}`));
    assert.equal(made.status, 201);
    const id = String(made.body.id);
    assert.equal((await Movement.findById(id).lean())!.flowKind, 'debt_principal');
    const bad = await call(token, 'PATCH', `/api/movements/${id}/flow`, { flowKind: 'dividend' }, testKey(`fk2-${seq}`));
    assert.equal(bad.status, 400);
    const fixed = await call(token, 'PATCH', `/api/movements/${id}/flow`, { flowKind: 'debt_interest' }, testKey(`fk3-${seq}`));
    assert.equal(fixed.status, 200);
    assert.equal((await Movement.findById(id).lean())!.flowKind, 'debt_interest');
    assert.equal(await balanceOf(a), 700);
    const stranger = await person();
    assert.equal((await call(stranger.token, 'PATCH', `/api/movements/${id}/flow`, { flowKind: 'expense' }, testKey(`fk4-${seq}`))).status, 404);
    // Cambiar el tipo a ingreso quita un significado que ya no encaja.
    await call(token, 'PATCH', `/api/movements/${id}`, { type: 'income', date: '2026-11-10', amount: 300, currency: 'EUR', category: 'Hipoteca', description: 'Cuota', accountId: a, applyToBalances: true }, testKey(`fk5-${seq}`));
    assert.equal((await Movement.findById(id).lean())!.flowKind, undefined);
  });

  it('corrección rápida de saldo: un ajuste, nunca ingreso ni gasto, y repetirla con la misma clave no duplica', async () => {
    const { userId, token } = await person();
    const a = await bank(userId, 410);
    const key = testKey(`corr-${seq}`);
    const first = await call(token, 'PATCH', `/api/accounts/${a}`, { balance: 432.15 }, key);
    assert.equal(first.status, 200);
    const again = await call(token, 'PATCH', `/api/accounts/${a}`, { balance: 432.15 }, key);
    assert.equal(again.replayed, true);
    assert.equal(await balanceOf(a), 432.15);
    const rows = await Movement.find({ userId }).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, 'adjustment');
    assert.equal(rows[0].direction, 'in');
    assert.equal(rows[0].amount, 22.15);
    assert.equal(await Movement.countDocuments({ userId, type: { $in: ['income', 'expense'] } }), 0);
  });
});
