import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeToken,
  decideRefresh,
  deviceLabel,
  hashSecret,
  newSecret,
  parseToken,
  readCookie,
  refreshCookie,
  rotatedPrevious,
  DEFAULT_SESSION_POLICY,
  KEEP_PREVIOUS,
  type StoredSession,
} from './sessions.ts';
import { verifySessionPayload } from './token-check.ts';

const id = 'a'.repeat(24);
const now = Date.UTC(2026, 11, 3, 10);

function session(secret: string, extra: Partial<StoredSession> = {}): StoredSession {
  return {
    id,
    userId: 'u1',
    currentHash: hashSecret(secret),
    previous: [],
    createdAt: new Date(now - 86_400_000),
    lastUsedAt: new Date(now - 3_600_000),
    expiresAt: new Date(now + 100 * 86_400_000),
    revokedAt: null,
    ...extra,
  };
}

test('el token de renovación es id + secreto aleatorio y se analiza sin lanzar', () => {
  const secret = newSecret();
  assert.ok(secret.length >= 43);
  assert.notEqual(secret, newSecret());
  assert.deepEqual(parseToken(composeToken(id, secret)), { sessionId: id, secret });
  for (const bad of [null, 42, '', 'x.y', `${id}.corto`, `${id}.${secret}.extra`, 'z'.repeat(300), `${'g'.repeat(24)}.${secret}`]) {
    assert.equal(parseToken(bad), null);
  }
});

test('en la base solo queda el resumen del secreto', () => {
  const secret = newSecret();
  const row = session(secret);
  assert.notEqual(row.currentHash, secret);
  assert.equal(row.currentHash.length, 64);
});

test('renovación: secreto actual rota; desconocido, revocado o caducado no', () => {
  const secret = newSecret();
  assert.equal(decideRefresh(session(secret), secret, now).kind, 'rotate');
  assert.equal(decideRefresh(session(secret), newSecret(), now).kind, 'invalid');
  assert.equal(decideRefresh(null, secret, now).kind, 'invalid');
  assert.equal(decideRefresh(session(secret, { revokedAt: new Date(now - 1) }), secret, now).kind, 'revoked');
  assert.equal(decideRefresh(session(secret, { expiresAt: new Date(now) }), secret, now).kind, 'expired');
  const idle = new Date(now - (DEFAULT_SESSION_POLICY.idleDays * 86_400_000 + 1));
  assert.equal(decideRefresh(session(secret, { lastUsedAt: idle }), secret, now).kind, 'expired');
});

test('reutilizar un secreto rotado revoca; dentro del margen de dos pestañas solo avisa', () => {
  const old = newSecret();
  const fresh = newSecret();
  const recent = session(fresh, { previous: [{ hash: hashSecret(old), at: new Date(now - 5_000) }] });
  assert.equal(decideRefresh(recent, old, now).kind, 'race');
  const stale = session(fresh, { previous: [{ hash: hashSecret(old), at: new Date(now - 120_000) }] });
  assert.equal(decideRefresh(stale, old, now).kind, 'reuse');
});

test('la rotación conserva solo los últimos resúmenes', () => {
  let row = session(newSecret());
  for (let i = 0; i < 9; i += 1) {
    const next = rotatedPrevious(row, new Date(now + i));
    row = { ...row, previous: next, currentHash: hashSecret(newSecret()) };
  }
  assert.equal(row.previous.length, KEEP_PREVIOUS);
});

test('la etiqueta del dispositivo es gruesa: sin versiones ni modelo', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
  assert.equal(deviceLabel(iphone), 'iPhone · Safari');
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36'), 'Android · Chrome');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/141 Safari/537.36 Edg/141'), 'Windows · Edge');
  assert.equal(deviceLabel(undefined), 'Dispositivo · Navegador');
  assert.ok(!/\d/.test(deviceLabel(iphone)));
});

test('cookie de renovación: HttpOnly, Secure, SameSite=Strict y prefijo __Host-', () => {
  const cookie = refreshCookie('abc.def', 3600);
  for (const part of ['__Host-balance_rt=', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=3600']) assert.ok(cookie.includes(part), part);
  assert.ok(!/Domain=/i.test(cookie));
  assert.equal(readCookie('a=1; __Host-balance_rt=abc.def; b=2', '__Host-balance_rt'), 'abc.def');
  assert.equal(readCookie(undefined, '__Host-balance_rt'), '');
  assert.equal(readCookie('x=%E0%A4%A', 'x'), '');
});

test('token de sesión: el de bloqueo no vale, la versión cerrada tampoco y el modo sin sesión se puede apagar', () => {
  const user = { sessionVersion: 2 };
  assert.equal(verifySessionPayload({ userId: 'u', sv: 2 }, user, true).ok, true);
  assert.deepEqual(verifySessionPayload({ userId: 'u', purpose: 'gate' }, user, true), { ok: false, message: 'La sesión no es válida.', code: 'invalid' });
  assert.equal((verifySessionPayload({ userId: 'u', sv: 1 }, user, true) as { code: string }).code, 'closed');
  assert.equal((verifySessionPayload({ userId: 'u', sv: 2 }, null, true) as { code: string }).code, 'invalid');
  assert.equal((verifySessionPayload({ userId: 'u', sv: 2 }, user, false) as { code: string }).code, 'session_required');
  assert.equal(verifySessionPayload({ userId: 'u', sv: 2, sid: id }, user, false).ok, true);
  assert.equal(verifySessionPayload(null, user, true).ok, false);
});
