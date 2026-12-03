import test from 'node:test';
import assert from 'node:assert/strict';
import { originAllowed, readSecurity, validateEnv } from './env-check.ts';

const prod = { NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(48), MONGODB_URI: 'mongodb+srv://u:p@c/patrimonio' };

test('sin variables nuevas, todo queda como hasta ahora', () => {
  const s = readSecurity(prod);
  assert.equal(s.authSessions, false);
  assert.equal(s.legacyTokens, true);
  assert.equal(s.refreshCookie, false);
  assert.equal(s.corsVercelPreviews, true);
  assert.equal(s.host, '0.0.0.0');
  assert.equal(s.trustProxyHops, 1);
  assert.equal(s.hsts, false);
  assert.equal(s.rateLimitStore, 'memory');
  assert.equal(s.accessLog, true);
  assert.equal(s.jobsCoordination, false);
  assert.equal(s.adminApi, false);
  assert.equal(readSecurity({ NODE_ENV: 'development' }).accessLog, false);
  assert.deepEqual(validateEnv(prod).errors, []);
});

test('la configuración actual de producción nunca falla por los avisos nuevos', () => {
  for (const secret of ['corto', 'patrimonio-secret-2025', 'cambia-esto-por-una-cadena-larga']) {
    assert.deepEqual(validateEnv({ ...prod, JWT_SECRET: secret }).errors, []);
  }
  assert.deepEqual(validateEnv({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40) }).errors, []);
  assert.ok(validateEnv({ ...prod, JWT_SECRET: 'corto' }).warnings.some((w) => w.includes('32')));
});

test('combinaciones inseguras al activar algo nuevo no arrancan', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ AUTH_REFRESH_COOKIE: 'on' }, /AUTH_SESSIONS/],
    [{ AUTH_SESSIONS: 'on', AUTH_REFRESH_COOKIE: 'on' }, /CORS_VERCEL_PREVIEWS/],
    [{ AUTH_LEGACY_TOKENS: 'off' }, /sin sesión/],
    [{ ADMIN_API: 'on', AUTH_SESSIONS: 'on' }, /HTTPS/],
    [{ ADMIN_API: 'on', HSTS: 'on' }, /AUTH_SESSIONS/],
    [{ APP_ENV: 'staging' }, /staging/],
  ];
  for (const [extra, pattern] of cases) {
    const report = validateEnv({ ...prod, ...extra });
    assert.ok(report.errors.some((e) => pattern.test(e)), JSON.stringify(extra));
  }
  assert.deepEqual(validateEnv({ ...prod, AUTH_SESSIONS: 'on', AUTH_REFRESH_COOKIE: 'on', CORS_VERCEL_PREVIEWS: 'off' }).errors, []);
});

test('valores fuera de rango o no reconocidos avisan y usan el valor por defecto', () => {
  const report = validateEnv({ ...prod, AUTH_ACCESS_TTL_MIN: '1', AUTH_SESSIONS: 'quizá', RATE_LIMIT_STORE: 'redis', TRUST_PROXY_HOPS: '-1' });
  assert.equal(report.security.accessTtlMinutes, 15);
  assert.equal(report.security.authSessions, false);
  assert.equal(report.security.rateLimitStore, 'memory');
  assert.equal(report.security.trustProxyHops, 1);
  assert.ok(report.warnings.length >= 4);
});

test('ningún mensaje incluye el valor de un secreto', () => {
  const secret = 'cambia-esto-SUPERSECRETO';
  const report = validateEnv({ ...prod, JWT_SECRET: secret });
  for (const line of [...report.errors, ...report.warnings]) assert.ok(!line.includes('SUPERSECRETO'));
});

test('CORS: exactos siempre, vista previa de Vercel solo si se permite, nunca http ni dominios parecidos', () => {
  const exact = ['https://balance.example'];
  assert.equal(originAllowed(undefined, exact, false), true);
  assert.equal(originAllowed('https://balance.example', exact, false), true);
  assert.equal(originAllowed('https://balance-client.vercel.app', exact, false), true);
  assert.equal(originAllowed('https://balance-client-git-main-noel.vercel.app', exact, true), true);
  assert.equal(originAllowed('https://balance-client-git-main-noel.vercel.app', exact, false), false);
  for (const bad of ['http://balance-client.vercel.app', 'https://balance-client.vercel.app.evil.com', 'https://evilbalance-client.vercel.app', 'https://x.balance-client.vercel.app', 'nada']) {
    assert.equal(originAllowed(bad, exact, true), false, bad);
  }
});
