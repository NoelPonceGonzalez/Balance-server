/**
 * MACROFASE 05 (M) — Integración entre sistemas sin base de datos: una sola definición para cada cifra (informes,
 * patrones, automatización y pantallas), invalidación al corregir y rendimiento con un historial grande.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monthBounds, monthSummary, summarize, type PfMove } from '../domain/personal-finance.js';
import { analyze, patternsOf, type AutoData } from './auto/engine.js';
import { FIXTURE_CATEGORIES, FIXTURE_TODAY, fixtureMoves } from './auto/fixture.js';
import { cached, invalidateOnWrite } from './cache.js';
import { buildReport, type ReportInput } from './reports/builder.js';
import { resolvePeriod } from './reports/period.js';

const moves = fixtureMoves({ restaurantSpike: true });
const data: AutoData = {
  today: FIXTURE_TODAY, moves, categories: FIXTURE_CATEGORIES, fixed: [], fixedSubscriptions: [{ name: 'Spotify', monthly: 10.99, annual: 131.88 }],
  budgets: [], snapshots: [], planning: null, concentration: null, quality: { unknown: 0, uncategorized: 0, review: 0 }, decisions: {},
};
const prefs = { excludeCategories: [], excludeMerchants: [] };
const analysis = analyze(data, prefs);
const inputOf = (list: PfMove[]): ReportInput => ({
  today: FIXTURE_TODAY, timezone: 'Europe/Madrid', generatedAt: '2026-12-02T10:00:00.000Z', moves: list, categories: FIXTURE_CATEGORIES, budgets: [],
  recurring: analysis.series, subscriptions: { monthly: analysis.savings.subscriptionsMonthly, annual: analysis.savings.subscriptionsAnnual }, netWorth: [], current: null, investments: null, performance: null,
});
const fact = (report: ReturnType<typeof buildReport>, id: string) => report.sections.flatMap((s) => s.facts).find((row) => row.id === id)?.value;

test('una definición: el ahorro del mes es el mismo en el informe, en los patrones y en la pantalla del mes', () => {
  const report = buildReport(resolvePeriod('monthly', { month: '2026-10' }, FIXTURE_TODAY), inputOf(moves));
  const screen = monthSummary(moves, '2026-10', FIXTURE_TODAY, FIXTURE_CATEGORIES);
  const pattern = patternsOf(data, prefs).savings.monthly.value.find((row) => row.month === '2026-10');
  assert.equal(fact(report, 'summary.savings'), screen.savings);
  assert.equal(pattern?.savings, screen.savings);
});

test('una definición: suscripciones y pagos recurrentes iguales en Automatización y en el informe', () => {
  const report = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), inputOf(moves));
  assert.equal(fact(report, 'recurring.subscriptionsMonthly'), analysis.savings.subscriptionsMonthly);
  const rows = report.sections.find((s) => s.id === 'recurring')?.table?.rows || [];
  assert.equal(rows.length, analysis.series.filter((row) => row.direction === 'out' && row.status !== 'dismissed').length);
});

test('corrección: un movimiento corregido cambia el informe calculado de nuevo, nunca uno anterior ya hecho', () => {
  const period = resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY);
  const before = buildReport(period, inputOf(moves));
  const frozen = JSON.stringify(before);
  const target = moves.find((move) => move.cls === 'expense' && move.eur != null && move.date.startsWith('2026-11'))!;
  const corrected = moves.map((move) => (move.id === target.id ? { ...move, eur: (move.eur as number) + 100 } : move));
  const after = buildReport(period, inputOf(corrected));
  assert.equal(Math.round(((fact(after, 'summary.spending') as number) - (fact(before, 'summary.spending') as number)) * 100) / 100, 100);
  assert.equal(JSON.stringify(before), frozen, 'el informe ya hecho no cambia');
});

test('invalidación: escribir (corregir un movimiento) vacía la caché del usuario; previsualizar un informe no', async () => {
  const fire = (method: string, url: string) => {
    const listeners: (() => void)[] = [];
    invalidateOnWrite({ method, originalUrl: url, userId: 'm1' } as { method: string; originalUrl: string }, { statusCode: 200, on: (_: 'finish', fn: () => void) => { listeners.push(fn); } }, () => undefined);
    listeners.forEach((fn) => fn());
  };
  await cached('m1', 'auto-data', 60_000, async () => 'v1', 0);
  fire('POST', '/api/ai/reports/preview');
  assert.equal(await cached('m1', 'auto-data', 60_000, async () => 'v2', 1), 'v1');
  fire('PATCH', '/api/movements/abc');
  assert.equal(await cached('m1', 'auto-data', 60_000, async () => 'v3', 2), 'v3');
});

test('rendimiento: 24 meses con más de 5.000 movimientos; informe anual y análisis en tiempos razonables', () => {
  const big: PfMove[] = [];
  for (let copy = 0; copy < 24; copy += 1) for (const move of moves) big.push({ ...move, id: `${move.id}-${copy}`, accountId: `acc${copy}`, description: `${move.description} ${copy}` });
  assert.ok(big.length >= 5_000, `${big.length}`);
  let started = performance.now();
  const report = buildReport(resolvePeriod('annual', { year: '2026' }, FIXTURE_TODAY), inputOf(big));
  const reportMs = performance.now() - started;
  started = performance.now();
  analyze({ ...data, moves: big }, prefs);
  const analyzeMs = performance.now() - started;
  assert.ok(report.sections.length > 5);
  assert.ok(reportMs < 1_000, `informe ${Math.round(reportMs)} ms`);
  assert.ok(analyzeMs < 2_000, `análisis ${Math.round(analyzeMs)} ms`);
  const year = summarize(big, { month: '2026', from: '2026-01-01', to: monthBounds('2026-12').to, days: 365 }, FIXTURE_TODAY, FIXTURE_CATEGORIES);
  assert.equal(fact(report, 'summary.income'), year.income);
});
