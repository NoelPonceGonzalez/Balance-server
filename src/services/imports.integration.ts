/**
 * 5.E — Importación por lotes con MongoDB real en memoria. Base patrimonio_test; nunca producción.
 * Vista previa, lote atómico, reintento con la misma clave, misma fila dos veces, duplicado que exige confirmar,
 * tipo obligatorio, moneda, lote demasiado grande, intentos fallidos en el historial, deshacer (entero, rechazado
 * tras editar o si un plan usa el movimiento) y aislamiento entre usuarios. Datos sintéticos.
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
const { Import } = await import('../models/Import.js');
const { signToken } = await import('../middleware/auth.js');
const importRoutes = (await import('../routes/imports.js')).default;
const ledger = await import('./ledger.js');

let server: Server;
let base = '';
let seq = 0;
const HASH = 'a'.repeat(64);

async function person() {
  seq += 1;
  const user = await User.create({ email: `i${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
  return { userId, bank, token: signToken(userId, user.email) };
}

type Call = { status: number; body: Record<string, any>; replayed: boolean };
async function call(token: string, method: string, path: string, body?: unknown, key?: string): Promise<Call> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${base}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any>, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

const rows = () => [
  { row: 1, date: '2026-11-03', amount: 45.2, type: 'expense', description: 'Super', currency: 'EUR' },
  { row: 2, date: '2026-11-05', amount: 2000, type: 'income', description: 'Nómina', currency: 'EUR', externalId: 'TX-2' },
  { row: 3, date: '2026-11-06', amount: 3.5, type: 'expense', description: 'Café', currency: 'EUR' },
];
const batch = (accountId: string, extra: Record<string, unknown> = {}) => ({ accountId, fileName: 'extracto.csv', fileKind: 'csv', fileHash: HASH, rows: rows(), ...extra });
const balance = async (id: string) => Number((await Account.findById(id).lean())?.balance);

describe('5.E: importación por lotes', () => {
  before(async () => {
    await clearTestDatabase();
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/imports', importRoutes);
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

  it('vista previa de solo lectura; el lote entra entero, una vez, y el reintento no lo repite', async () => {
    const { bank, token } = await person();
    const preview = await call(token, 'POST', '/api/imports/preview', batch(bank));
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.verdicts.map((v: { kind: string }) => v.kind), ['new', 'new', 'new']);
    assert.equal(await Movement.countDocuments({ accountId: bank }), 0);
    const key = testKey('lote-uno');
    const first = await call(token, 'POST', '/api/imports', batch(bank), key);
    assert.equal(first.status, 201);
    assert.equal(first.body.imported, 3);
    assert.equal(await balance(bank), 1_000 - 45.2 + 2000 - 3.5);
    const again = await call(token, 'POST', '/api/imports', batch(bank), key);
    assert.equal(again.status, 201);
    assert.equal(again.replayed, true);
    assert.equal(await Movement.countDocuments({ accountId: bank }), 3);
    const twice = await call(token, 'POST', '/api/imports', batch(bank), testKey('lote-uno-otra-vez'));
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, 'already_imported');
    assert.equal(await Movement.countDocuments({ accountId: bank }), 3);
    const after2 = await call(token, 'POST', '/api/imports/preview', batch(bank));
    assert.deepEqual(after2.body.verdicts.map((v: { kind: string }) => v.kind), ['same_file', 'external_id', 'same_file']);
  });

  it('atómico: una fila mala no deja nada guardado y el intento queda como fallido', async () => {
    const { userId, bank, token } = await person();
    const bad = rows();
    bad[2] = { ...bad[2], currency: 'USD' };
    const res = await call(token, 'POST', '/api/imports', batch(bank, { rows: bad }), testKey('lote-malo'));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'currency_mismatch');
    assert.equal(await Movement.countDocuments({ accountId: bank }), 0);
    assert.equal(await balance(bank), 1_000);
    const history = await call(token, 'GET', '/api/imports');
    assert.equal(history.body.imports[0].status, 'failed');
    assert.equal(history.body.imports[0].failure, 'currency_mismatch');
    assert.equal(await Import.countDocuments({ userId, status: 'applied' }), 0);
  });

  it('el tipo lo elige el usuario; demasiadas filas se rechazan; duplicado exacto exige confirmar', async () => {
    const { userId, bank, token } = await person();
    const untyped = rows().map(({ type: _type, ...rest }) => rest);
    const noType = await call(token, 'POST', '/api/imports', batch(bank, { rows: untyped }), testKey('sin-tipo'));
    assert.equal(noType.status, 400);
    assert.equal(noType.body.code, 'type_required');
    const big = Array.from({ length: 501 }, (_, index) => ({ ...rows()[0], row: index + 1, description: `F${index}` }));
    const tooBig = await call(token, 'POST', '/api/imports', batch(bank, { rows: big }), testKey('grande'));
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.body.code, 'batch_too_large');
    await ledger.createMovement(userId, { type: 'expense', date: '2026-11-03', amount: 45.2, currency: 'EUR', description: 'Super', accountId: bank, applyToBalances: true });
    const dup = await call(token, 'POST', '/api/imports', batch(bank, { fileHash: 'b'.repeat(64) }), testKey('dup'));
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'duplicate');
    const ok = await call(token, 'POST', '/api/imports', batch(bank, { fileHash: 'b'.repeat(64), confirmed: [1] }), testKey('dup-confirmado'));
    assert.equal(ok.status, 201);
    assert.equal(await Movement.countDocuments({ accountId: bank }), 4);
  });

  it('deshacer: entero y con clave; rechazado con motivo si se editó o lo usa un plan', async () => {
    const { userId, bank, token } = await person();
    const done = await call(token, 'POST', '/api/imports', batch(bank), testKey('para-deshacer'));
    const undo = await call(token, 'DELETE', `/api/imports/${done.body.id}`, undefined, testKey('deshacer'));
    assert.equal(undo.status, 200);
    assert.equal(undo.body.removed, 3);
    assert.equal(await balance(bank), 1_000);
    const replay = await call(token, 'DELETE', `/api/imports/${done.body.id}`, undefined, testKey('deshacer'));
    assert.equal(replay.replayed, true);
    const twice = await call(token, 'DELETE', `/api/imports/${done.body.id}`, undefined, testKey('deshacer-2'));
    assert.equal(twice.status, 409);
    assert.equal(twice.body.code, 'undo_blocked');

    const edited = await call(token, 'POST', '/api/imports', batch(bank, { fileHash: 'c'.repeat(64), rows: rows().map((r) => ({ ...r, externalId: undefined })) }), testKey('editar'));
    const [first] = edited.body.movementIds as string[];
    await ledger.updateMovement(userId, first, { type: 'expense', date: '2026-11-03', amount: 50, currency: 'EUR', description: 'Super', accountId: bank, applyToBalances: true });
    const blocked = await call(token, 'DELETE', `/api/imports/${edited.body.id}`, undefined, testKey('deshacer-editado'));
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /se editó/);
    assert.equal(await Movement.countDocuments({ importId: edited.body.id }), 3);

    const used = await call(token, 'POST', '/api/imports', batch(bank, { fileHash: 'd'.repeat(64), rows: rows().map((r) => ({ ...r, externalId: undefined, description: `${r.description} 2` })) }), testKey('usado'));
    await Plan.create({ userId, name: 'Colchón', openingBalance: 0, startDate: '2026-01-01', targetAmount: 1000, targetDate: '2027-01-01', monthlySavings: 50, cashMoves: [{ key: 'k', movementId: used.body.movementIds[1], amount: 2000, date: '2026-11-05', direction: 'in' }] });
    const refused = await call(token, 'DELETE', `/api/imports/${used.body.id}`, undefined, testKey('deshacer-usado'));
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /Colchón/);
  });

  it('aislamiento: otro usuario no ve ni deshace el lote, ni importa en una cuenta ajena', async () => {
    const owner = await person();
    const other = await person();
    const done = await call(owner.token, 'POST', '/api/imports', batch(owner.bank), testKey('ajeno'));
    assert.equal((await call(other.token, 'GET', '/api/imports')).body.imports.length, 0);
    assert.equal((await call(other.token, 'DELETE', `/api/imports/${done.body.id}`, undefined, testKey('ajeno-deshacer'))).status, 404);
    assert.equal((await call(other.token, 'POST', '/api/imports', batch(owner.bank, { fileHash: 'e'.repeat(64) }), testKey('ajeno-cuenta'))).status, 404);
  });
});
