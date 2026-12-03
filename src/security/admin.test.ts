import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { activeRoles, ADMIN_PERMISSIONS, can, freshGate, NEEDS_CONFIRMATION, ROLE_PERMISSIONS, ADMIN_GATE_MAX_AGE_SECONDS } from './admin-rbac.ts';
import { planReconcile, summarizeUncertain } from '../ai/reconcile-service.ts';

const now = new Date('2026-12-03T10:00:00Z');

test('sin concesión no hay rol; revocada o caducada tampoco; roles desconocidos se ignoran', () => {
  assert.deepEqual(activeRoles(null, now), []);
  assert.deepEqual(activeRoles({ roles: ['operator'], revokedAt: new Date() }, now), []);
  assert.deepEqual(activeRoles({ roles: ['operator'], expiresAt: new Date(now.getTime() - 1) }, now), []);
  assert.deepEqual(activeRoles({ roles: ['root', 'superadmin', 'viewer'] }, now), ['viewer']);
});

test('el observador solo lee; el operador puede cambiar; las escrituras exigen confirmación', () => {
  assert.equal(can(['viewer'], 'status.read'), true);
  for (const write of ['reservations.reconcile', 'flags.write', 'entitlements.write'] as const) {
    assert.equal(can(['viewer'], write), false);
    assert.equal(can(['operator'], write), true);
    assert.ok(NEEDS_CONFIRMATION.includes(write));
  }
  assert.equal(can([], 'status.read'), false);
  assert.ok(ROLE_PERMISSIONS.viewer.every((p) => p.endsWith('.read')));
  assert.ok(ADMIN_PERMISSIONS.every((p) => !/movement|account|holding|plan\.|receipt|conversation/.test(p)));
});

test('autenticación reforzada: solo un gate propio, de bloqueo y reciente', () => {
  const t = Math.floor(now.getTime() / 1000);
  assert.equal(freshGate({ purpose: 'gate', userId: 'u1', iat: t - 60 }, 'u1', t), true);
  assert.equal(freshGate({ purpose: 'gate', userId: 'u1', iat: t - ADMIN_GATE_MAX_AGE_SECONDS - 1 }, 'u1', t), false);
  assert.equal(freshGate({ purpose: 'gate', userId: 'u2', iat: t }, 'u1', t), false);
  assert.equal(freshGate({ userId: 'u1', iat: t }, 'u1', t), false);
  assert.equal(freshGate({ purpose: 'gate', userId: 'u1' }, 'u1', t), false);
  assert.equal(freshGate({ purpose: 'gate', userId: 'u1', iat: t + 3600 }, 'u1', t), false);
  assert.equal(freshGate(null, 'u1', t), false);
});

test('conciliar exige reserva incierta, evidencia y quién concilia; nunca inventa un coste', () => {
  const r = { status: 'uncertain', micro: 50_000 };
  assert.throws(() => planReconcile(null, { usd: '0.01', evidence: 'panel 123', actor: 'ana' }), /no existe/);
  assert.throws(() => planReconcile({ status: 'reconciled', micro: 1 }, { usd: '0.01', evidence: 'panel 123', actor: 'ana' }), /no está incierta/);
  assert.throws(() => planReconcile(r, { usd: '0.01', evidence: '', actor: 'ana' }), /evidencia/);
  assert.throws(() => planReconcile(r, { usd: '0.01', evidence: 'x', actor: 'ana' }), /evidencia/);
  assert.throws(() => planReconcile(r, { usd: '0.01', evidence: 'panel 123', actor: '' }), /quién/);
  assert.throws(() => planReconcile(r, { usd: 'abc', evidence: 'panel 123', actor: 'ana' }));
  const plan = planReconcile(r, { usd: '0.012', evidence: ' panel uso 2026-12-03 req_abc ', actor: 'ana' });
  assert.equal(plan.actualMicro, 12_000);
  assert.equal(plan.deltaMicro, -38_000);
  assert.equal(plan.evidence, 'panel uso 2026-12-03 req_abc');
  assert.equal(plan.warning, null);
  assert.ok(planReconcile(r, { usd: '0.2', evidence: 'factura 7', actor: 'ana' }).warning);
});

test('resumen de inciertas: total al peor caso, antigüedad y sin el identificador completo', () => {
  const rows = [
    { id: 'r1', userId: '65f0c0ffee0000000000abcd', micro: 10_000, reason: 'timeout', uncertainAt: new Date(now.getTime() - 2 * 3_600_000) },
    { id: 'r2', userId: '65f0c0ffee0000000000ef01', micro: 30_000, reason: 'network', uncertainAt: new Date(now.getTime() - 9 * 86_400_000) },
  ];
  const s = summarizeUncertain(rows, now);
  assert.equal(s.count, 2);
  assert.equal(s.worstCaseMicro, 40_000);
  assert.equal(s.oldestDays, 9);
  assert.deepEqual(s.byAge, { '<1d': 1, '1-7d': 0, '>7d': 1 });
  assert.ok(!JSON.stringify(s).includes('65f0c0ffee'));
});

test('la ruta de administración no se monta sin ADMIN_API y no tiene un administrador por defecto', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const index = fs.readFileSync(path.join(root, 'index.ts'), 'utf8');
  assert.match(index, /if \(security\.adminApi\) app\.use\('\/api\/admin'/);
  const model = fs.readFileSync(path.join(root, 'models', 'AdminGrant.ts'), 'utf8');
  assert.ok(!/default:\s*\[\s*'operator'|default:\s*\[\s*'viewer'/.test(model));
  const api = fs.readFileSync(path.join(root, 'security', 'admin-api.ts'), 'utf8');
  assert.ok(!/req\.(query|body)\.(role|admin|isAdmin)/.test(api), 'el rol nunca sale de la petición');
  assert.match(api, /router\.use\(authenticateToken, rateLimit\(/);
});
