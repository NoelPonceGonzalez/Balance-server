import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cached, invalidateOnWrite, invalidateUser } from './cache.js';

test('caché por usuario: aislada, con caducidad e invalidada al escribir', async () => {
  let loads = 0;
  const load = (value: string) => async () => { loads += 1; return value; };
  assert.equal(await cached('u1', 'x', 1000, load('a'), 0), 'a');
  assert.equal(await cached('u1', 'x', 1000, load('b'), 500), 'a');
  assert.equal(await cached('u2', 'x', 1000, load('c'), 500), 'c', 'otro usuario nunca ve lo del primero');
  assert.equal(await cached('u1', 'x', 1000, load('d'), 1500), 'd', 'caducado');
  invalidateUser('u1');
  assert.equal(await cached('u1', 'x', 1000, load('e'), 1600), 'e', 'invalidado tras escribir');
  assert.equal(loads, 4);
  await assert.rejects(cached('u3', 'y', 1000, async () => { throw new Error('x'); }, 0));
  assert.equal(await cached('u3', 'y', 1000, load('ok'), 1), 'ok', 'un error no se guarda');
});

test('middleware: solo escrituras correctas de un usuario autenticado invalidan su caché', async () => {
  const run = (method: string, status: number, userId?: string) => {
    const listeners: (() => void)[] = [];
    const req = { method, userId } as { method: string; userId?: string };
    const res = { statusCode: status, on: (_: 'finish', fn: () => void) => { listeners.push(fn); } };
    invalidateOnWrite(req, res, () => undefined);
    listeners.forEach((fn) => fn());
  };
  await cached('u9', 'k', 60_000, async () => 'v1', 0);
  run('GET', 200, 'u9');
  run('POST', 400, 'u9');
  run('POST', 200);
  assert.equal(await cached('u9', 'k', 60_000, async () => 'v2', 1), 'v1');
  run('PATCH', 200, 'u9');
  assert.equal(await cached('u9', 'k', 60_000, async () => 'v3', 2), 'v3');
  const listeners: (() => void)[] = [];
  invalidateOnWrite({ method: 'POST', originalUrl: '/api/ai/auto/classify', userId: 'u9' } as { method: string; originalUrl: string }, { statusCode: 200, on: (_: 'finish', fn: () => void) => { listeners.push(fn); } }, () => undefined);
  listeners.forEach((fn) => fn());
  assert.equal(await cached('u9', 'k', 60_000, async () => 'v4', 3), 'v3', 'clasificar no invalida');
});
