import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, isDuplicateKeyError, priorDecision, readIdempotencyKey, requestFingerprint } from './idempotency.js';

test('sin cabecera la petición se atiende como antes; con cabecera mal formada se rechaza', () => {
  assert.deepEqual(readIdempotencyKey(undefined), { ok: true, key: null });
  assert.deepEqual(readIdempotencyKey(''), { ok: true, key: null });
  assert.deepEqual(readIdempotencyKey('8b1f3c2e-6a4d-4f0e-9c1b-2d3e4f5a6b7c'), { ok: true, key: '8b1f3c2e-6a4d-4f0e-9c1b-2d3e4f5a6b7c' });
  assert.equal(readIdempotencyKey('corta').ok, false);
  assert.equal(readIdempotencyKey('con espacios dentro de la clave').ok, false);
  assert.equal(readIdempotencyKey('x'.repeat(129)).ok, false);
  assert.equal(readIdempotencyKey(['a'.repeat(20), 'b'.repeat(20)]).ok, false);
  assert.equal(readIdempotencyKey(42).ok, false);
});

test('la huella no depende del orden de los campos ni de los undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: undefined, e: [3, { z: 1, y: 2 }] } }), '{"a":{"d":2,"e":[3,{"y":2,"z":1}]},"b":1}');
  const one = requestFingerprint('POST /api/movements', { amount: 30, accountId: 'x', type: 'expense' });
  const two = requestFingerprint('POST /api/movements', { type: 'expense', accountId: 'x', amount: 30, note: undefined });
  assert.equal(one, two);
});

test('otros datos u otra operación dan otra huella', () => {
  const base = requestFingerprint('POST /api/movements', { amount: 30 });
  assert.notEqual(base, requestFingerprint('POST /api/movements', { amount: 30.01 }));
  assert.notEqual(base, requestFingerprint('POST /api/limits', { amount: 30 }));
});

test('decisión ante un registro previo de la misma clave', () => {
  assert.equal(priorDecision(null, 'h'), 'run');
  assert.equal(priorDecision({ requestHash: 'h', status: 201 }, 'h'), 'replay');
  assert.equal(priorDecision({ requestHash: 'h', status: 201 }, 'otra'), 'mismatch');
  assert.equal(priorDecision({ requestHash: 'h', status: 0 }, 'h'), 'pending');
});

test('reconoce el error de clave duplicada de MongoDB aunque venga envuelto', () => {
  assert.equal(isDuplicateKeyError({ code: 11000 }), true);
  assert.equal(isDuplicateKeyError({ codeName: 'DuplicateKey' }), true);
  assert.equal(isDuplicateKeyError({ errorResponse: { code: 11000 } }), true);
  assert.equal(isDuplicateKeyError({ cause: { code: 11000 } }), true);
  assert.equal(isDuplicateKeyError({ code: 112 }), false);
  assert.equal(isDuplicateKeyError(null), false);
});
