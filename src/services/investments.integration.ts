/**
 * 5.B — Investments con MongoDB real en memoria. Base patrimonio_test; nunca producción.
 * Compras en tandas, venta parcial, dividendo con retención, comisión aparte, aportaciones y traspasos internos,
 * edición y borrado de operaciones y aislamiento entre usuarios. Solo lectura: no escribe nada.
 */
import { after, before, describe, it } from 'node:test';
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
const { signToken } = await import('../middleware/auth.js');
const investmentRoutes = (await import('../routes/investments.js')).default;
const ledger = await import('./ledger.js');

type Input = Parameters<typeof ledger.createMovement>[1];
let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `i${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

async function setup(userId: string) {
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 10_000 }))._id);
  const broker = String((await Account.create({ userId, name: 'Bróker', platform: 'Prueba', kind: 'broker', tracking: 'positions', currency: 'EUR', balance: 0 }))._id);
  const etf = String((await Holding.create({ userId, accountId: broker, name: 'ETF Mundo', assetClass: 'etf', currency: 'EUR', quantity: 0, unitMarketValue: 120, priceSource: 'market' }))._id);
  return { bank, broker, etf };
}

const move = (accountId: string, type: Input['type'], amount: number, extra: Partial<Input> = {}): Input => ({
  type, date: '2025-06-01', amount, currency: 'EUR', description: `${type} ${amount} ${Math.random()}`, accountId, applyToBalances: true, confirmDuplicate: true, ...extra,
});

async function read(token: string, path = '/api/investments') {
  const res = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe('5.B: Investments', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/investments', investmentRoutes);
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

  it('aportación, dos tandas, venta parcial, dividendo con retención y comisión aparte', async () => {
    const { userId, token } = await person();
    const { bank, broker, etf } = await setup(userId);
    await ledger.createMovement(userId, move(bank, 'transfer', 3_000, { counterAccountId: broker, date: '2025-01-01' }));
    await ledger.createMovement(userId, move(broker, 'buy', 1_000, { holdingId: etf, quantity: 10, date: '2025-01-02' }));
    await ledger.createMovement(userId, move(broker, 'buy', 1_000, { holdingId: etf, quantity: 10, date: '2025-03-01' }));
    const sale = await ledger.createMovement(userId, move(broker, 'sell', 600, { holdingId: etf, quantity: 5, date: '2025-06-01' }));
    await ledger.createMovement(userId, move(broker, 'reward', 30, { holdingId: etf, category: 'Dividendo', withholding: 7, date: '2025-07-01' } as Partial<Input>));
    await ledger.createMovement(userId, move(broker, 'fee', 4, { date: '2025-08-01' }));
    const { status, body } = await read(token);
    assert.equal(status, 200);
    const position = body.positions.find((row: { id: string }) => row.id === etf);
    assert.equal(position.quantity, 15);
    assert.equal(position.reconciled, true);
    assert.equal(position.buysEur, 2_000);
    assert.equal(position.sellsEur, 600);
    assert.equal(position.realizedEur, 100);
    assert.equal(position.valueEur, 1_800);
    assert.equal(position.unrealizedEur, 300);
    assert.equal(position.dividendsEur, 30);
    assert.equal(position.withholdingEur, 7);
    assert.equal(body.totals.standaloneFeesEur, 4);
    assert.equal(body.totals.totalEur, 100 + 300 + 30 - 4);
    assert.equal(body.totals.xirr.status, 'ok');
    // El traspaso del banco al bróker es una aportación al conjunto; la compra dentro del bróker no lo es.
    assert.equal(body.contributions.in, 3_000);
    assert.equal(body.contributions.net, 3_000);
    // Editar y borrar la venta: el resultado sigue al libro.
    await ledger.deleteMovement(userId, sale.id);
    const after = (await read(token)).body.positions.find((row: { id: string }) => row.id === etf);
    assert.equal(after.quantity, 20);
    assert.equal(after.realizedEur, 0);
  });

  it('pieza apuntada a mano sin compras: coste desconocido y fuera de la XIRR, sin inventar', async () => {
    const { userId, token } = await person();
    const { broker } = await setup(userId);
    await Holding.create({ userId, accountId: broker, name: 'Acción heredada', assetClass: 'stock', currency: 'EUR', quantity: 3, unitMarketValue: 50, priceSource: 'manual', costBasis: null });
    const { body } = await read(token);
    const row = body.positions.find((item: { name: string }) => item.name === 'Acción heredada');
    assert.equal(row.unrealizedEur, null);
    assert.equal(row.totalEur, null);
    assert.equal(row.reconciled, false);
    assert.ok(body.totals.excludedFromXirr.includes('Acción heredada'));
    assert.deepEqual(body.exposure.unknown, ['Sector', 'Región', 'Emisor']);
  });

  it('aislamiento y análisis sin fotos suficientes', async () => {
    const me = await person();
    const other = await person();
    const { broker, etf } = await setup(me.userId);
    await ledger.createMovement(me.userId, move(broker, 'buy', 500, { holdingId: etf, quantity: 5 }));
    const theirs = await read(other.token);
    assert.equal(theirs.body.positions.length, 0);
    assert.equal(theirs.body.totals.valueEur, 0);
    const analysis = await read(me.token, '/api/investments/analysis?days=365');
    assert.equal(analysis.status, 200);
    assert.equal(analysis.body.twr.status, 'insufficient');
    assert.equal(analysis.body.twr.cumulative, null);
  });
});
