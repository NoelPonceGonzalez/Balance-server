/**
 * RF2 (3.E): flujo cliente-servidor de la captura de cartera. Las fixtures son las del cliente
 * (client/src/lib/fixtures/capture-import.scenarios.json): el cuerpo que construye la cámara se aplica aquí en una
 * sola operación sobre una base con las mismas cuentas y piezas. Capturas sintéticas, no reales.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';
import { testKey } from '../test/keys.ts';

await startTestDatabase();
const mongoose = (await import('mongoose')).default;
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Holding } = await import('../models/Holding.js');
const { Movement } = await import('../models/Movement.js');
const { signToken } = await import('../middleware/auth.js');
const imports = await import('./wallet-import.js');

type Fixture = {
  accounts: { id: string; name: string; platform: string; kind: string; tracking: string; balance: number; currency: string }[];
  book: { _id: string; accountId: string; name: string; symbol: string; currency: string; quantity: number; unitMarketValue: number; costBasis: number; quoteSource: string; quoteId: string }[];
  scenarios: { name: string; chosen?: string; expected: Record<string, unknown>; after?: { accounts?: Record<string, number>; holdings?: Record<string, number>; created?: number; movements?: number; newAccountBalance?: number } }[];
};
const data = JSON.parse(readFileSync(new URL('../test/fixtures/capture-import.scenarios.json', import.meta.url), 'utf8')) as Fixture;
const plans = data.scenarios.filter((sc) => sc.expected && (sc.expected as { kind?: string }).kind !== 'ask-origin');

let server: Server;
let base = '';
let token = '';
let userId = '';

async function send(body: unknown, key?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = testKey(key);
  const res = await fetch(`${base}/api/wallets/import`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, replayed: res.headers.get('Idempotent-Replayed') === 'true', body: (await res.json()) as Record<string, unknown> };
}

async function seed() {
  await clearTestDatabase();
  const user = await User.create({ email: 'captura@balance.test', passwordHash: 'no-es-una-contraseña', name: 'Captura' });
  userId = String(user._id);
  token = signToken(userId, user.email);
  for (const account of data.accounts) {
    await Account.create({ _id: new mongoose.Types.ObjectId(account.id), userId, name: account.name, platform: account.platform, kind: account.kind, tracking: account.tracking, currency: account.currency, balance: account.balance });
  }
  for (const item of data.book) {
    const { _id, ...rest } = item;
    await Holding.create({ _id: new mongoose.Types.ObjectId(_id), userId, assetClass: 'crypto', ...rest });
  }
}
const cashOf = async (id: string) => (await Account.findById(id).lean())!.balance;
const qtyOf = async (id: string) => (await Holding.findById(id).lean())!.quantity;
const worth = async () => {
  const [accounts, holdings] = await Promise.all([Account.find({ userId }).lean(), Holding.find({ userId }).lean()]);
  return Math.round((accounts.reduce((sum, row) => sum + row.balance, 0) + holdings.reduce((sum, row) => sum + row.quantity * (row.unitMarketValue ?? 0), 0)) * 100) / 100;
};

describe('RF2: captura de cartera de la cámara → una importación atómica', () => {
  before(async () => {
    imports.importEffects.attachQuote = async () => undefined;
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/wallets', (await import('../routes/wallets.js')).default);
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
  beforeEach(seed);
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  for (const sc of plans) {
    it(`${sc.name}: se aplica entera; el reintento con la misma clave no duplica`, async () => {
      const reply = await send(sc.expected, `captura-${sc.name}`);
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      const moves = await Movement.countDocuments({ userId });
      for (const [id, value] of Object.entries(sc.after?.accounts || {})) assert.equal(await cashOf(id), value, `${sc.name}: saldo ${id}`);
      for (const [id, value] of Object.entries(sc.after?.holdings || {})) assert.equal(await qtyOf(id), value, `${sc.name}: cantidad ${id}`);
      if (sc.after?.movements != null) assert.equal(moves, sc.after.movements, `${sc.name}: movimientos`);
      if (sc.after?.created != null) assert.equal((reply.body.created as string[]).length, sc.after.created);
      if (sc.after?.newAccountBalance != null) assert.equal(await cashOf(String(reply.body.accountId)), sc.after.newAccountBalance);
      const before = await worth();
      const again = await send(sc.expected, `captura-${sc.name}`);
      assert.equal(again.status, 201);
      assert.equal(again.replayed, true);
      assert.equal(await Movement.countDocuments({ userId }), moves, 'el reintento no apunta nada');
      assert.equal(await worth(), before, 'ni crea patrimonio');
    });
  }

  it('traspasos entre carteras propias: el patrimonio total no cambia', async () => {
    for (const name of ['traspaso desde otra cartera', 'la moneda se ha ido a otra cartera', 'lista de actividad del banco']) {
      await seed();
      const sc = plans.find((item) => item.name.startsWith(name))!;
      const quotes = new Map(data.book.map((item) => [item.quoteId, item.unitMarketValue]));
      const before = await worth();
      assert.equal((await send(sc.expected)).status, 201);
      // La pieza nueva aún no tiene cotización (se enlaza fuera de la transacción): se valora como su origen.
      for (const row of await Holding.find({ userId, unitMarketValue: null })) await Holding.updateOne({ _id: row._id }, { $set: { unitMarketValue: quotes.get(row.quoteId || '') ?? 0 } });
      assert.equal(await worth(), before, sc.name);
    }
  });

  it('si la cartera cambió mientras se revisaba la captura (otro dispositivo), 409 y no se aplica nada', async () => {
    const sc = plans.find((item) => item.name.startsWith('compra con el efectivo'))!;
    await Holding.updateOne({ _id: data.book[0]._id }, { $set: { quantity: 0.012 } });
    const reply = await send(sc.expected, 'captura-desfasada');
    assert.equal(reply.status, 409);
    assert.equal(reply.body.code, 'stale_capture');
    assert.equal(await Movement.countDocuments({ userId }), 0);
    assert.equal(await cashOf(data.accounts[0].id), 1000);
    // La clave no queda gastada: tras revisar con los datos nuevos se puede guardar.
    const fixed = { ...sc.expected, lines: [{ ...(sc.expected.lines as Record<string, unknown>[])[0], expectedQuantity: 0.012 }] };
    assert.equal((await send(fixed, 'captura-desfasada')).status, 201);
    assert.equal(await qtyOf(data.book[0]._id), 0.015);
  });

  it('fallo a mitad de la captura: no queda nada apuntado (ni la pieza nueva ni el efectivo)', async () => {
    const sc = plans.find((item) => item.name.startsWith('cuenta nueva'))!;
    const plan = imports.readImportPlan(sc.expected);
    const accountsBefore = await Account.countDocuments({ userId });
    await assert.rejects(imports.importWallet(userId, plan, null, { afterLine: async () => { throw new Error('corte simulado'); } }));
    assert.equal(await Account.countDocuments({ userId }), accountsBefore);
    assert.equal(await Holding.countDocuments({ userId }), data.book.length);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });

  it('dos envíos simultáneos de la misma captura con la misma clave: una sola importación', async () => {
    const sc = plans.find((item) => item.name.startsWith('compra con el efectivo'))!;
    const replies = await Promise.all([1, 2, 3].map(() => send(sc.expected, 'captura-simultanea')));
    assert.ok(replies.some((reply) => reply.status === 201));
    assert.equal(await Movement.countDocuments({ userId }), 1);
    assert.equal(await qtyOf(data.book[0]._id), 0.015);
  });

  it('nadie importa con las piezas o cuentas de otro usuario', async () => {
    const sc = plans.find((item) => item.name.startsWith('traspaso desde otra cartera'))!;
    const other = await User.create({ email: 'otro@balance.test', passwordHash: 'no-es-una-contraseña', name: 'Otro' });
    const mine = await Account.create({ userId: other._id, name: 'Suya', platform: 'P', kind: 'exchange', tracking: 'positions', currency: 'EUR', balance: 0 });
    token = signToken(String(other._id), other.email);
    const reply = await send({ ...sc.expected, account: { id: String(mine._id) } });
    assert.equal(reply.status, 404);
    assert.equal(await qtyOf(data.book[1]._id), 1);
  });
});
