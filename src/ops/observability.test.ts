import test from 'node:test';
import assert from 'node:assert/strict';
import { configureLog, logEvent, operationOf, pseudonym, redact, requestIdOf } from './log.ts';
import { count, metricsSnapshot, percentile, recordRequest, resetMetrics } from './metrics.ts';
import { evaluateAlerts } from './alerts.ts';

test('el registro nunca contiene secretos ni datos financieros por nombre de campo', () => {
  const lines: string[] = [];
  configureLog({ sink: (line) => lines.push(line), pseudonymKey: 'clave-prueba' });
  logEvent({ svc: 'api', op: 'POST /api/auth/login', password: 'hunter22', token: 'eyJhbGci', headers: { authorization: 'Bearer x', cookie: 'a=b' }, email: 'ana@example.com', amount: 1234.56, iban: 'ES00', nested: { apiKey: 'sk-1', prompt: 'mi saldo' }, status: 200 });
  const line = lines[0];
  for (const secret of ['hunter22', 'eyJhbGci', 'Bearer x', 'a=b', 'ana@example.com', '1234.56', 'ES00', 'sk-1', 'mi saldo']) assert.ok(!line.includes(secret), secret);
  const parsed = JSON.parse(line);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.svc, 'api');
  assert.ok(parsed.t);
});

test('textos largos recortados y profundidad acotada', () => {
  const out = redact({ a: 'x'.repeat(500), deep: { b: { c: { d: { e: 1 } } } } }) as Record<string, unknown>;
  assert.ok(String(out.a).length <= 201);
  assert.ok(JSON.stringify(out).includes('[…]'));
});

test('seudónimo estable, distinto por clave y sin el identificador', () => {
  configureLog({ pseudonymKey: 'k1' });
  const a = pseudonym('65f0c0ffee0000000000abcd');
  assert.equal(a, pseudonym('65f0c0ffee0000000000abcd'));
  assert.equal(a!.length, 12);
  assert.ok(!a!.includes('65f0'));
  configureLog({ pseudonymKey: 'k2' });
  assert.notEqual(pseudonym('65f0c0ffee0000000000abcd'), a);
  assert.equal(pseudonym(undefined), null);
});

test('identificador de petición: se acepta uno seguro, se reemplaza uno peligroso', () => {
  assert.equal(requestIdOf('abc-12345'), 'abc-12345');
  for (const bad of ['corto', 'x'.repeat(80), 'a b c d e f g h', '<script>alert(1)</script>', undefined, 42]) {
    const rid = requestIdOf(bad);
    assert.notEqual(rid, bad);
    assert.match(rid, /^[0-9a-f-]{36}$/);
  }
});

test('la operación usa el patrón de ruta, nunca la URL con identificadores', () => {
  assert.equal(operationOf('GET', '/api/plans', '/:id'), 'GET /api/plans/:id');
  assert.equal(operationOf('POST', '/api/movements', '/'), 'POST /api/movements');
  assert.equal(operationOf('GET', '/api/x', undefined), 'GET (sin ruta)');
});

test('métricas por operación con percentiles aproximados', () => {
  resetMetrics();
  for (let i = 0; i < 95; i += 1) recordRequest('GET /api/dashboard', 200, 40);
  for (let i = 0; i < 5; i += 1) recordRequest('GET /api/dashboard', 500, 3000);
  recordRequest('POST /api/auth/login', 401, 120);
  count('rate_limited', 3);
  const snap = metricsSnapshot();
  assert.equal(snap.requests, 101);
  assert.equal(snap.serverErrors, 5);
  assert.equal(snap.clientErrors, 1);
  assert.equal(snap.operations[0].op, 'GET /api/dashboard');
  assert.equal(snap.operations[0].p95Ms, 50);
  assert.equal(snap.counters.rate_limited, 3);
  assert.equal(percentile([0, 0, 0], 0.5), null);
});

test('alertas operativas: errores, procesos atascados, IA, avisos e índices', () => {
  resetMetrics();
  for (let i = 0; i < 60; i += 1) recordRequest('GET /api/x', i < 10 ? 500 : 200, 10);
  const now = 10_000_000;
  const job = { name: 'mercado', priority: 'high' as const, intervalMs: 60_000, running: true, runs: 1, failures: 3, skippedOverlap: 0, skippedLease: 0, lastStartAt: now - 400_000, lastEndAt: null, lastDurationMs: null, lastOk: false, lastErrorCode: 'ECONNRESET' };
  const alerts = evaluateAlerts({ metrics: metricsSnapshot(), jobs: [job], dbConnected: false, now, ai: { globalExhausted: true, uncertainReservations: 2 }, push: { sentLastHour: 2, failedLastHour: 10 }, indexes: { missing: 1 } });
  const codes = alerts.map((a) => a.code);
  for (const code of ['db_down', 'error_rate', 'job_stuck:mercado', 'job_failing:mercado', 'ai_budget', 'ai_uncertain', 'push_failures', 'indexes']) assert.ok(codes.includes(code), code);
  resetMetrics();
  assert.deepEqual(evaluateAlerts({ metrics: metricsSnapshot(), jobs: [], dbConnected: true, now }), []);
});
