/**
 * MACROFASE 05 (J) — Planes, indicadores de administración, métricas mínimas y vista del plan para el usuario.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdminInputError, entitlementPatch, flagsPatch, parseAdminArgs, reconcileAmount, usageMetrics } from './admin.js';
import { MemoryBudgetLedger } from './budget.js';
import { CATALOG_DATA } from './catalog.js';
import { DEFAULT_LIMITS, readAiConfig } from './config.js';
import { resolveEntitlement, type EntitlementRecord } from './entitlements.js';
import { AiError } from './errors.js';
import { AiGateway, type RunInput, type RuntimeFlags } from './gateway.js';
import { MockProvider } from './providers/mock.js';
import { planView } from './plan-view.js';
import { MemoryUsageSink } from './usage.js';

const NOW = new Date('2026-12-02T10:00:00Z');

test('argumentos: opciones, posicionales, --aplicar y valores que faltan', () => {
  const parsed = parseAdminArgs(['plan', 'abc', '--plan', 'intelligence', '--actor', 'noel', '--aplicar']);
  assert.equal(parsed.command, 'plan');
  assert.deepEqual(parsed.positional, ['abc']);
  assert.deepEqual(parsed.options, { plan: 'intelligence', actor: 'noel' });
  assert.equal(parsed.apply, true);
  assert.equal(parsed.production, false);
  assert.throws(() => parseAdminArgs(['plan', 'abc', '--plan']), AdminInputError);
  assert.equal(parseAdminArgs([]).command, 'ayuda');
});

test('cambios de plan validados: plan, fecha, estado, experimental, modelos, funciones y límites', () => {
  const set = entitlementPatch({ plan: 'intelligence-trial', hasta: '2027-01-31', estado: 'suspendido', experimental: 'si', modelos: 'claude-haiku,claude-sonnet', apagar: 'summary', limites: '{"userDailyUsd":0.02}' });
  assert.equal(set.plan, 'intelligence-trial');
  assert.equal((set.until as Date).toISOString(), '2027-01-31T23:59:59.000Z');
  assert.equal(set.status, 'suspended');
  assert.equal(set.experimental, true);
  assert.deepEqual(set.allowedModels, ['claude-haiku', 'claude-sonnet']);
  assert.deepEqual(set.disabledFeatures, ['summary']);
  assert.deepEqual(set.limits, { userDailyUsd: 0.02 });
  for (const bad of [{ plan: 'oro' }, { hasta: '31/01/2027' }, { estado: 'borrado' }, { modelos: 'gpt-x' }, { apagar: 'todo' }, { limites: '{"globalDailyUsd":1}' }, { limites: '{"userDailyUsd":-1}' }, { experimental: 'quizá' }, {}]) {
    assert.throws(() => entitlementPatch(bad as Record<string, string>), AdminInputError, JSON.stringify(bad));
  }
  assert.equal(entitlementPatch({ hasta: 'nunca' }).until, null);
  assert.deepEqual(entitlementPatch({ modelos: 'todos' }).allowedModels, []);
});

test('indicadores: apagar todo, un proveedor o una función sobre el estado actual', () => {
  const base = { off: false, providers: [], features: [] };
  assert.deepEqual(flagsPatch({ 'apagar-todo': 'si' }, base), { off: true, providers: [], features: [] });
  assert.deepEqual(flagsPatch({ proveedor: 'anthropic=off' }, base).providers, ['anthropic']);
  assert.deepEqual(flagsPatch({ proveedor: 'anthropic=on' }, { ...base, providers: ['anthropic', 'openai'] }).providers, ['openai']);
  assert.deepEqual(flagsPatch({ funcion: 'assistant=off' }, base).features, ['assistant']);
  assert.throws(() => flagsPatch({ proveedor: 'claude=off' }, base), AdminInputError);
  assert.throws(() => flagsPatch({}, base), AdminInputError);
});

test('métricas mínimas: recuentos y costes agregados, sin contenido', () => {
  const metrics = usageMetrics([
    { userId: 'a', feature: 'assistant', model: 'claude-sonnet', provider: 'anthropic', status: 'ok', error: null, estimatedMicro: 6_000, reportedMicro: null, demo: false },
    { userId: 'b', feature: 'assistant', model: 'claude-sonnet', provider: 'anthropic', status: 'uncertain', error: 'timeout', estimatedMicro: 30_000, reportedMicro: null, demo: false },
    { userId: 'a', feature: 'summary', model: 'claude-haiku', provider: 'anthropic', status: 'error', error: 'rate_limited', estimatedMicro: 0, reportedMicro: null, demo: false },
    { userId: 'c', feature: 'assistant', model: 'balance-demo', provider: 'mock', status: 'ok', error: null, estimatedMicro: 0, reportedMicro: null, demo: true },
  ]);
  assert.equal(metrics.runs, 3);
  assert.equal(metrics.demoRuns, 1);
  assert.equal(metrics.users, 2);
  assert.equal(metrics.costUsd, 0.036);
  assert.equal(metrics.uncertainRuns, 1);
  assert.deepEqual(metrics.errors, { timeout: 1, rate_limited: 1 });
  assert.ok(!Object.keys(metrics).some((key) => /question|answer|text|message/i.test(key)));
});

test('conciliación: importe confirmado en micro-USD, sin negativos', () => {
  assert.equal(reconcileAmount('0,0123'), 12_300);
  assert.throws(() => reconcileAmount('-1'), AdminInputError);
  assert.throws(() => reconcileAmount('abc'), AdminInputError);
});

test('plan efectivo: suspendido quita la IA con modelo; experimental la añade; caducado vuelve a básico', () => {
  const suspended = resolveEntitlement({ plan: 'intelligence', status: 'suspended' }, DEFAULT_LIMITS, NOW);
  assert.equal(suspended.status, 'suspended');
  assert.ok(!suspended.capabilities.includes('ai.assistant'));
  assert.ok(suspended.capabilities.includes('insights.deterministic'), 'lo determinista sigue');
  const experimental = resolveEntitlement({ plan: 'intelligence', experimental: true }, DEFAULT_LIMITS, NOW);
  assert.ok(experimental.capabilities.includes('ai.experimental'));
  const expired = resolveEntitlement({ plan: 'experimental', until: new Date('2026-11-01T00:00:00Z'), allowedModels: ['claude-haiku'] }, DEFAULT_LIMITS, NOW);
  assert.equal(expired.plan, 'basic');
  assert.equal(expired.allowedModels, null, 'lo del registro caducado no aplica');
});

function gatewayWith(record: EntitlementRecord, flags?: () => Promise<RuntimeFlags>) {
  const config = readAiConfig({ NODE_ENV: 'test', AI_ENABLED: 'true', AI_DEMO: 'true' });
  return new AiGateway({
    config, models: CATALOG_DATA, providers: { mock: new MockProvider(true) }, ledger: new MemoryBudgetLedger(), usage: new MemoryUsageSink(),
    entitlement: async () => resolveEntitlement(record, config.limits, NOW), consent: async () => true, ...(flags ? { flags } : {}), now: () => NOW,
  });
}
const ask = (overrides: Partial<RunInput> = {}): RunInput => ({ userId: 'u1', feature: 'assistant', task: 'assistant', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }], sensitivity: 'personal-financial', ...overrides });

test('gateway: función apagada para un usuario, indicadores en caliente y fallo al leerlos (cerrado)', async () => {
  await assert.rejects(gatewayWith({ plan: 'intelligence', disabledFeatures: ['assistant'] }).run(ask()), (error: AiError) => error.code === 'feature_disabled');
  await assert.rejects(gatewayWith({ plan: 'intelligence' }, async () => ({ off: true, providers: [], features: [] })).run(ask()), (error: AiError) => error.code === 'disabled');
  await assert.rejects(gatewayWith({ plan: 'intelligence' }, async () => ({ off: false, providers: [], features: ['assistant'] })).run(ask()), (error: AiError) => error.code === 'feature_disabled');
  await assert.rejects(gatewayWith({ plan: 'intelligence' }, async () => { throw new Error('sin base'); }).run(ask()), (error: AiError) => error.code === 'disabled');
  const ok = await gatewayWith({ plan: 'intelligence' }, async () => ({ off: false, providers: [], features: [] })).run(ask());
  assert.equal(ok.demo, true);
  await assert.rejects(gatewayWith({ plan: 'intelligence', status: 'suspended' }).run(ask()), (error: AiError) => error.code === 'not_entitled');
});

test('vista del plan para el usuario: porcentajes, renovación y motivos; sin dólares', async () => {
  const view = await gatewayWith({ plan: 'intelligence-trial', until: new Date('2027-01-31T23:59:59Z'), disabledFeatures: ['summary'] }).userPlan('u1');
  assert.equal(view.planLabel, 'Prueba de Inteligencia');
  assert.equal(view.until, '2027-01-31T23:59:59.000Z');
  assert.equal(view.quota.dayUsedPct, 0);
  assert.equal(view.renews.day, '2026-12-03T00:00:00.000Z');
  assert.equal(view.renews.month, '2027-01-01T00:00:00.000Z');
  assert.ok(view.unavailable.some((row) => row.feature === 'summary' && /desactivada/.test(row.reason)));
  assert.ok(!/usd|Usd|\$/.test(JSON.stringify(view)), 'sin dólares ni precios');
  const used = planView(resolveEntitlement({ plan: 'intelligence' }, DEFAULT_LIMITS, NOW), { day: DEFAULT_LIMITS.userDailyUsd * 500_000, month: 0, runs: 3 }, {}, NOW);
  assert.equal(used.quota.dayUsedPct, 50);
  assert.equal(used.quota.runsLeft, DEFAULT_LIMITS.userDailyRuns - 3);
});
