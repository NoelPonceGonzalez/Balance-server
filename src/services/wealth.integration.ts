/**
 * 5.A — Wealth con MongoDB real en memoria. Base patrimonio_test; nunca producción.
 * Bienes y deudas: alta, valoraciones (actualizar, corregir, retirar), financiación, archivado, idempotencia,
 * aislamiento entre usuarios y que nada de esto crea movimientos ni toca saldos.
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
const { WealthItem } = await import('../models/WealthItem.js');
const { signToken } = await import('../middleware/auth.js');
const wealthRoutes = (await import('../routes/wealth.js')).default;

let server: Server;
let base = '';
let seq = 0;

async function person() {
  seq += 1;
  const user = await User.create({ email: `w${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return { userId: String(user._id), token: signToken(String(user._id), user.email) };
}

type Call = { status: number; body: Record<string, unknown>; replayed: boolean };
async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Call> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}
type View = { assets: { eur: number }; liabilities: { eur: number }; net: { eur: number; coverage: { complete: boolean } }; liquidity: Record<string, { eur: number }>; financed: { assetId: string; financed: number | null; netEur: number | null }[] };
const viewOf = async (token: string) => ((await call(token, 'GET', '/api/wealth')).body.view as View);

describe('5.A: Wealth', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json());
    app.use('/api/wealth', wealthRoutes);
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

  it('cuentas + vivienda con hipoteca: patrimonio neto, financiación y sin movimientos', async () => {
    const { userId, token } = await person();
    await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 20_000 });
    const home = await call(token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'home', name: 'Vivienda', value: 250_000, valueDate: '2026-01-01', acquisitionValue: 200_000, acquiredOn: '2020-05-01' }, testKey(`home-${seq}`));
    assert.equal(home.status, 201);
    const homeId = String(home.body.id);
    const loan = await call(token, 'POST', '/api/wealth/items', { side: 'liability', kind: 'mortgage', name: 'Hipoteca', value: 150_000, valueDate: '2026-01-01', linkedAssetId: homeId }, testKey(`mort-${seq}`));
    assert.equal(loan.status, 201);
    const view = await viewOf(token);
    assert.equal(view.assets.eur, 270_000);
    assert.equal(view.liabilities.eur, 150_000);
    assert.equal(view.net.eur, 120_000);
    assert.equal(view.liquidity.available.eur, 20_000);
    assert.equal(view.liquidity.illiquid.eur, 250_000);
    const financed = view.financed.find((row) => row.assetId === homeId)!;
    assert.deepEqual([financed.financed, financed.netEur], [0.6, 100_000]);
    assert.equal(await Movement.countDocuments({ userId }), 0);
    assert.equal((await Account.findOne({ userId }).lean())!.balance, 20_000);
  });

  it('valorar, corregir y retirar: el pasado no se pierde y la clave evita duplicados', async () => {
    const { token } = await person();
    const made = await call(token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'vehicle', name: 'Coche', value: 15_000, valueDate: '2025-06-01' }, testKey(`car-${seq}`));
    const id = String(made.body.id);
    const key = testKey(`car-val-${seq}`);
    const first = await call(token, 'POST', `/api/wealth/items/${id}/valuations`, { value: 13_000, date: '2026-01-10' }, key);
    const again = await call(token, 'POST', `/api/wealth/items/${id}/valuations`, { value: 13_000, date: '2026-01-10' }, key);
    assert.equal(first.status, 201);
    assert.equal(again.replayed, true);
    let doc = (await WealthItem.findById(id).lean())!;
    assert.equal(doc.valuations.length, 2);
    const vid = String(first.body.valuationId);
    const fixed = await call(token, 'POST', `/api/wealth/items/${id}/valuations/${vid}/correct`, { value: 12_500 }, testKey(`car-fix-${seq}`));
    assert.equal(fixed.status, 200);
    doc = (await WealthItem.findById(id).lean())!;
    assert.equal(doc.valuations.length, 3);
    assert.equal(String(doc.valuations[1].supersededBy), String(fixed.body.valuationId));
    assert.equal((await viewOf(token)).assets.eur, 12_500);
    // Corregir otra vez la ya sustituida: no.
    const stale = await call(token, 'POST', `/api/wealth/items/${id}/valuations/${vid}/correct`, { value: 1 }, testKey(`car-fix2-${seq}`));
    assert.equal(stale.status, 409);
    const voided = await call(token, 'POST', `/api/wealth/items/${id}/valuations/${String(fixed.body.valuationId)}/void`, {}, testKey(`car-void-${seq}`));
    assert.equal(voided.status, 200);
    assert.equal((await viewOf(token)).assets.eur, 15_000);
    const history = await call(token, 'GET', '/api/wealth/items');
    assert.equal(((history.body.items as { valuations: unknown[] }[])[0]).valuations.length, 3);
  });

  it('reglas: tipo, valor negativo, fecha futura, enlace a algo que no es un bien propio', async () => {
    const { token } = await person();
    const stranger = await person();
    const theirs = await call(stranger.token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'home', name: 'Ajeno', value: 1 }, testKey(`ajeno-${seq}`));
    const bad = [
      { side: 'asset', kind: 'mortgage', name: 'X' },
      { side: 'other', kind: 'home', name: 'X' },
      { side: 'liability', kind: 'debt', name: 'X', value: -5 },
      { side: 'asset', kind: 'home', name: 'X', value: 5, valueDate: '2999-01-01' },
      { side: 'liability', kind: 'mortgage', name: 'X', linkedAssetId: String(theirs.body.id) },
      { side: 'asset', kind: 'property', name: 'X', currency: 'USD', eurPerUnit: -1 },
    ];
    for (const [index, body] of bad.entries()) {
      const res = await call(token, 'POST', '/api/wealth/items', body, testKey(`mal-${index}-${seq}`));
      assert.equal(res.status, 400, `caso ${index}: ${JSON.stringify(res.body)}`);
    }
    assert.equal((await call(token, 'GET', '/api/wealth/items')).body.items instanceof Array, true);
    assert.equal(((await call(token, 'GET', '/api/wealth/items')).body.items as unknown[]).length, 0);
  });

  it('aislamiento: otro usuario no ve ni cambia mis bienes', async () => {
    const me = await person();
    const other = await person();
    const made = await call(me.token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'metal', name: 'Oro', value: 3_000 }, testKey(`oro-${seq}`));
    const id = String(made.body.id);
    assert.equal(((await call(other.token, 'GET', '/api/wealth/items')).body.items as unknown[]).length, 0);
    assert.equal((await viewOf(other.token)).assets.eur, 0);
    assert.equal((await call(other.token, 'POST', `/api/wealth/items/${id}/valuations`, { value: 1 }, testKey(`oro-x-${seq}`))).status, 404);
    assert.equal((await call(other.token, 'PATCH', `/api/wealth/items/${id}`, { archived: true }, testKey(`oro-y-${seq}`))).status, 404);
    assert.equal((await viewOf(me.token)).assets.eur, 3_000);
  });

  it('archivar saca del patrimonio sin borrar; excluir lo enseña sin sumarlo; otra moneda sin cambio queda incompleta', async () => {
    const { token } = await person();
    const art = await call(token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'collectible', name: 'Cuadro', value: 4_000 }, testKey(`art-${seq}`));
    await call(token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'collectible', name: 'Sellos', value: 900, counts: false }, testKey(`sellos-${seq}`));
    assert.equal((await viewOf(token)).assets.eur, 4_000);
    const archived = await call(token, 'PATCH', `/api/wealth/items/${String(art.body.id)}`, { archived: true }, testKey(`art-arch-${seq}`));
    assert.equal(archived.status, 200);
    assert.equal((await viewOf(token)).assets.eur, 0);
    assert.equal(((await call(token, 'GET', '/api/wealth/items?archived=1')).body.items as unknown[]).length, 1);
    await call(token, 'POST', '/api/wealth/items', { side: 'asset', kind: 'property', name: 'Casa USA', currency: 'USD', value: 100_000 }, testKey(`usa-${seq}`));
    const view = await viewOf(token);
    assert.equal(view.net.coverage.complete, false);
    assert.equal(view.assets.eur, 0);
  });
});
