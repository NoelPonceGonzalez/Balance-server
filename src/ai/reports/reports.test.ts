import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetStatus, monthBounds, monthSummary, summarize } from '../../domain/personal-finance.js';
import { FIXTURE_CATEGORIES, FIXTURE_TODAY, fixtureMoves } from '../auto/fixture.js';
import { detectRecurring, recurringChanges, savingsView } from '../auto/recurring.js';
import { buildReport, type ReportInput } from './builder.js';
import { PeriodError, resolvePeriod } from './period.js';
import type { ReportContent } from './types.js';

const moves = fixtureMoves({ restaurantSpike: true });
const series = detectRecurring(moves, { today: FIXTURE_TODAY, fixed: [] });
const savings = savingsView(series, recurringChanges(series, moves, FIXTURE_TODAY, []), []);

function netWorth() {
  const points: { day: string; netEur: number | null; complete: boolean }[] = [];
  let value = 20000;
  for (let t = Date.parse('2025-06-01T00:00:00Z'); t <= Date.parse(`${FIXTURE_TODAY}T00:00:00Z`); t += 86_400_000) {
    value += 12;
    points.push({ day: new Date(t).toISOString().slice(0, 10), netEur: Math.round(value * 100) / 100, complete: true });
  }
  return points;
}

const input: ReportInput = {
  today: FIXTURE_TODAY,
  timezone: 'Europe/Madrid',
  generatedAt: '2026-12-02T10:00:00.000Z',
  moves,
  categories: FIXTURE_CATEGORIES,
  budgets: [{ id: 'b1', category: 'Alimentación', amount: 300, from: '2026-01', to: null }],
  recurring: series,
  subscriptions: { monthly: savings.subscriptionsMonthly, annual: savings.subscriptionsAnnual },
  netWorth: netWorth(),
  current: {
    asOf: FIXTURE_TODAY, netEur: 26000, assetsEur: 30000, liabilitiesEur: 4000, availableEur: 8000, missing: [],
    goals: [{ name: 'Colchón', targetAmount: 10000, targetDate: '2027-06-30', accumulated: 6000, pct: 0.6, state: 'on-track' }],
    shared: { groups: 0, net: 0, pendingOut: 0, pendingIn: 0 },
    upcoming: [
      { date: '2026-12-05', name: 'Alquiler', amount: 850, direction: 'out', status: 'expected', source: 'fixed' },
      { date: '2026-12-20', name: 'Fecha objetivo · Viaje', amount: 3000, direction: 'in', status: 'expected', source: 'goal-target' },
      { date: '2027-03-01', name: 'Lejos', amount: 99, direction: 'out', status: 'expected', source: 'fixed' },
    ],
    tax: { year: 2026, dividends: 120, withheld: 22.8, dividendRows: 2, withheldRows: 1 },
  },
  investments: null,
  performance: null,
};

const facts = (report: ReportContent) => new Map(report.sections.flatMap((section) => section.facts.map((row) => [row.id, row] as const)));
const section = (report: ReportContent, id: string) => report.sections.find((row) => row.id === id);

describe('M05 (F) — periodos', () => {
  it('semana de lunes a domingo; por defecto la última completa', () => {
    const p = resolvePeriod('weekly', {}, FIXTURE_TODAY);
    assert.equal(p.from, '2026-11-23');
    assert.equal(p.to, '2026-11-29');
    assert.equal(p.partial, false);
    assert.equal(p.previous?.from, '2026-11-16');
    const current = resolvePeriod('weekly', { week: FIXTURE_TODAY }, FIXTURE_TODAY);
    assert.equal(current.from, '2026-11-30');
    assert.equal(current.partial, true);
    assert.equal(current.elapsedDays, 3);
    assert.equal(current.previous?.to, '2026-11-25', 'mismos días de la semana anterior');
  });
  it('mes: por defecto el anterior; en curso compara mismos días; año anterior', () => {
    const p = resolvePeriod('monthly', {}, FIXTURE_TODAY);
    assert.equal(p.from, '2026-11-01');
    assert.equal(p.to, '2026-11-30');
    assert.equal(p.lastYear?.from, '2025-11-01');
    const running = resolvePeriod('monthly', { month: '2026-12' }, FIXTURE_TODAY);
    assert.equal(running.previous?.to, '2026-11-02');
    assert.throws(() => resolvePeriod('monthly', { month: '2027-01' }, FIXTURE_TODAY), PeriodError);
    assert.throws(() => resolvePeriod('monthly', { month: '2026-13' }, FIXTURE_TODAY), PeriodError);
  });
  it('febrero bisiesto y fin de año', () => {
    assert.equal(resolvePeriod('monthly', { month: '2024-02' }, FIXTURE_TODAY).days, 29);
    const w = resolvePeriod('weekly', { week: '2025-12-31' }, FIXTURE_TODAY);
    assert.equal(w.from, '2025-12-29');
    assert.equal(w.to, '2026-01-04');
  });
  it('personalizado: valida fechas, orden y dos años como máximo', () => {
    assert.throws(() => resolvePeriod('custom', { from: '2026-02-30', to: '2026-03-01' }, FIXTURE_TODAY), PeriodError);
    assert.throws(() => resolvePeriod('custom', { from: '2026-05-01', to: '2026-04-01' }, FIXTURE_TODAY), PeriodError);
    assert.throws(() => resolvePeriod('custom', { from: '2023-01-01', to: '2025-12-31' }, FIXTURE_TODAY), PeriodError);
    const p = resolvePeriod('custom', { from: '2026-10-01', to: '2026-10-31' }, FIXTURE_TODAY);
    assert.equal(p.previous?.from, '2026-08-31');
    assert.equal(p.previous?.to, '2026-09-30');
  });
});

describe('M05 (F) — informes coherentes con las pantallas', () => {
  const monthly = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), input);
  const f = facts(monthly);

  it('el resumen mensual es exactamente el de la pantalla del mes (monthSummary)', () => {
    const screen = monthSummary(moves, '2026-11', FIXTURE_TODAY, FIXTURE_CATEGORIES);
    assert.equal(f.get('summary.income')?.value, screen.income);
    assert.equal(f.get('summary.spending')?.value, screen.spending);
    assert.equal(f.get('summary.savings')?.value, screen.savings);
    assert.equal(f.get('summary.savingsRate')?.value, Math.round((screen.savingsRate as number) * 1000) / 10);
    const prev = monthSummary(moves, '2026-10', FIXTURE_TODAY, FIXTURE_CATEGORIES);
    assert.equal(f.get('summary.spending')?.previous, prev.spending);
  });
  it('presupuestos con la misma función que la pantalla', () => {
    const screen = budgetStatus(input.budgets, monthSummary(moves, '2026-11', FIXTURE_TODAY, FIXTURE_CATEGORIES), FIXTURE_CATEGORIES);
    const rows = section(monthly, 'budgets')?.table?.rows || [];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].spent, screen[0].spent);
  });
  it('las categorías suman el gasto y el traspaso propio no es ingreso', () => {
    const rows = section(monthly, 'categories')?.table?.rows || [];
    const total = Math.round(rows.reduce((s, row) => s + (row.eur as number), 0) * 100) / 100;
    assert.equal(total, f.get('summary.spending')?.value);
    const income = section(monthly, 'income')?.table?.rows || [];
    assert.ok(!income.some((row) => /transfer/i.test(String(row.source))));
  });
  it('recurrentes: estimación marcada y cobrado del periodo registrado', () => {
    const rec = section(monthly, 'recurring');
    assert.equal(rec?.basis, 'estimate');
    assert.equal(f.get('recurring.charged')?.basis, 'confirmed');
    assert.equal(f.get('recurring.subscriptionsMonthly')?.value, savings.subscriptionsMonthly);
    assert.ok(rec?.notes.some((note) => /no significa que el servicio se haya dado de baja/.test(note)));
  });
  it('patrimonio: variación desde la foto anterior al periodo y aviso de que no es ahorro', () => {
    assert.equal(f.get('wealth.start')?.value, input.netWorth.find((p) => p.day === '2026-10-31')?.netEur);
    assert.equal(f.get('wealth.end')?.value, input.netWorth.find((p) => p.day === '2026-11-30')?.netEur);
    assert.ok(section(monthly, 'wealth')?.notes.some((note) => /no es lo mismo que el ahorro/.test(note)));
  });
  it('lo previsto va aparte: sin hitos de objetivos y dentro del horizonte', () => {
    const up = section(monthly, 'upcoming');
    assert.equal(up?.basis, 'forecast');
    assert.deepEqual(up?.table?.rows.map((row) => row.name), ['Alquiler']);
  });
  it('lo de hoy se distingue del periodo', () => {
    assert.equal(section(monthly, 'situation')?.basis, 'current');
    assert.equal(f.get('now.net')?.basis, 'current');
  });
  it('cada cifra tiene id único y una unidad', () => {
    const ids = monthly.sections.flatMap((s) => s.facts.map((row) => row.id));
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(monthly.sections.every((s) => s.facts.every((row) => ['EUR', '%', 'count', 'date', 'text', 'days'].includes(row.unit))));
  });
  it('el movimiento sin cambio a euros se cuenta como dato que falta', () => {
    const withUnknown = buildReport(resolvePeriod('custom', { from: '2026-11-01', to: '2026-12-02' }, FIXTURE_TODAY), input);
    const unknown = moves.filter((move) => move.eur == null && move.date.slice(0, 10) >= '2026-11-01' && move.date.slice(0, 10) <= '2026-12-02').length;
    assert.ok(unknown > 0);
    assert.equal(withUnknown.meta.coverage.unknownMoves, unknown);
    assert.equal(withUnknown.meta.coverage.complete, false);
  });
});

describe('M05 (F) — semanal, anual, personalizado e inversiones', () => {
  it('semanal: resumen igual a summarize de la semana, día a día y próximos 7 días', () => {
    const p = resolvePeriod('weekly', {}, FIXTURE_TODAY);
    const report = buildReport(p, input);
    const s = summarize(moves, { month: 'w', from: p.from, to: p.to, days: 7 }, FIXTURE_TODAY, FIXTURE_CATEGORIES);
    assert.equal(facts(report).get('summary.spending')?.value, s.spending);
    assert.equal(section(report, 'evolution')?.table?.rows.length, 7);
    assert.equal(section(report, 'budgets'), undefined);
    assert.match(section(report, 'upcoming')?.title || '', /7 días/);
  });
  it('anual en curso: parcial, doce meses como mucho, aviso fiscal', () => {
    const report = buildReport(resolvePeriod('annual', {}, FIXTURE_TODAY), input);
    assert.equal(report.period.partial, true);
    assert.equal(report.meta.disclaimer, 'Este informe no es una declaración fiscal oficial.');
    const tax = section(report, 'tax');
    assert.ok(tax?.notes.some((note) => /No es una declaración fiscal/.test(note)));
    assert.equal(section(report, 'evolution')?.table?.rows.length, 12);
    const total = monthBounds('2026-01').from;
    assert.equal(facts(report).get('summary.income')?.value, summarize(moves, { month: 'y', from: total, to: '2026-12-31', days: 365 }, FIXTURE_TODAY, FIXTURE_CATEGORIES).income);
  });
  it('anual de un año pasado no inventa retenciones: remite a Impuestos', () => {
    const report = buildReport(resolvePeriod('annual', { year: 2025 }, FIXTURE_TODAY), input);
    assert.equal(section(report, 'tax')?.status, 'empty');
    assert.equal(section(report, 'upcoming'), undefined, 'un año pasado no lleva compromisos futuros');
  });
  it('detecta la compra extraordinaria y no la confunde con recurrente', () => {
    const report = buildReport(resolvePeriod('annual', { year: 2026 }, FIXTURE_TODAY), input);
    const rows = section(report, 'extraordinary')?.table?.rows || [];
    assert.ok(rows.some((row) => /media ?markt/i.test(String(row.description))));
    assert.ok(!rows.some((row) => /netflix|alquiler/i.test(String(row.description))));
  });
  it('sin datos: apartados vacíos, sin cifras inventadas', () => {
    const empty = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), { ...input, moves: [], recurring: [], netWorth: [], current: null, subscriptions: null });
    assert.equal(section(empty, 'summary')?.status, 'empty');
    assert.equal(section(empty, 'wealth')?.status, 'insufficient');
    assert.equal(section(empty, 'situation'), undefined);
    assert.equal(section(empty, 'categories')?.status, 'empty');
  });
  it('inversiones: sin cartera lo dice; con cartera marca estimaciones y no recomienda', () => {
    const p = resolvePeriod('investments', { days: 90 }, FIXTURE_TODAY);
    assert.equal(p.from, '2026-09-04');
    const none = buildReport(p, input);
    assert.equal(section(none, 'portfolio')?.status, 'empty');
    const report = buildReport(p, {
      ...input,
      investments: {
        totals: { valueEur: 10000, valueComplete: true, openCostEur: 9000, openCostComplete: true, unrealizedEur: 1000, unrealizedPct: 0.1111, realizedEur: 50, dividendsEur: 30, interestEur: 0, rewardsEur: 0, withholdingEur: 5.7, standaloneFeesEur: 2, totalEur: 1078 },
        basis: { cost: 'Coste medio del libro (no el FIFO de la renta)', result: 'Rentabilidad económica, no beneficio fiscal' },
        byClass: [{ label: 'Fondos', eur: 7000, share: 0.7 }, { label: 'Acciones', eur: 3000, share: 0.3 }],
        byCurrency: [{ label: 'EUR', eur: 10000, share: 1 }],
        concentration: { top1: 0.7, top5: 1, count: 2 },
        positions: [{ name: 'Fondo indexado', assetClass: 'fund', valueEur: 7000, unrealizedEur: 800, unrealizedPct: 0.129, totalEur: 820, quantity: 10 }, { name: 'Vendida', assetClass: 'stock', valueEur: 0, unrealizedEur: 0, unrealizedPct: null, totalEur: 40, quantity: 0 }],
        missing: [],
      },
      performance: { twr: { status: 'estimate', cumulative: 0.034, annual: null, from: '2026-09-04', to: FIXTURE_TODAY }, volatility: 0.12, maxDrawdown: 0.05, counts: { exact: 80, estimate: 3, gaps: 0, days: 90 } },
    });
    const f = facts(report);
    assert.equal(f.get('portfolio.unrealized')?.basis, 'estimate');
    assert.equal(f.get('performance.twr')?.value, 3.4);
    assert.equal(f.get('performance.maxDrawdown')?.value, -5);
    assert.equal(section(report, 'positions')?.table?.rows.length, 1, 'las cerradas no salen');
    assert.equal(report.meta.disclaimer, 'Información, no recomendación de inversión.');
    assert.ok(section(report, 'portfolio')?.notes.includes('No es una recomendación de inversión.'));
  });
  it('mismo input, mismo informe (determinista)', () => {
    const p = resolvePeriod('monthly', { month: '2026-10' }, FIXTURE_TODAY);
    assert.deepEqual(buildReport(p, input), buildReport(p, input));
  });
});

describe('M05 (H) — resumen determinista', async () => {
  const { statementsOf, euros } = await import('./statements.js');
  it('cada frase se apoya en cifras que existen en el informe', () => {
    for (const kind of ['weekly', 'monthly', 'annual'] as const) {
      const report = buildReport(resolvePeriod(kind, {}, FIXTURE_TODAY), input);
      const ids = new Set(report.sections.flatMap((s) => s.facts.map((row) => row.id)));
      const statements = statementsOf(report);
      assert.ok(statements.length > 0);
      for (const st of statements) for (const id of st.facts) assert.ok(ids.has(id), `${st.id} → ${id}`);
    }
  });
  it('las cifras de las frases son las del informe', () => {
    const report = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), input);
    const spending = facts(report).get('summary.spending')?.value as number;
    const st = statementsOf(report).find((row) => row.id === 'spending');
    assert.ok(st?.text.includes(euros(spending)));
  });
  it('sin datos no inventa: una sola frase neutra', () => {
    const empty = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), { ...input, moves: [], recurring: [], netWorth: [], current: null, subscriptions: null });
    assert.deepEqual(statementsOf(empty).map((row) => row.id), ['empty']);
  });
  it('formato de euros con miles y signo', () => {
    assert.equal(euros(1234.5), '1.235 €');
    assert.equal(euros(-45.5), '−45,50 €');
    assert.equal(euros(1234567), '1.234.567 €');
  });
  it('sin palabras de juicio ni consejo regulado', () => {
    const all = (['weekly', 'monthly', 'annual'] as const).flatMap((kind) => statementsOf(buildReport(resolvePeriod(kind, {}, FIXTURE_TODAY), input)).map((row) => row.text));
    assert.ok(!all.some((t) => /deber[ií]as|compra|vende|invierte en|fraude|irresponsable|mal gestionad/i.test(t)), all.join(' | '));
  });
});
