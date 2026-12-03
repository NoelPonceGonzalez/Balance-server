import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { monthBounds, summarize } from '../../domain/personal-finance.js';
import { detectAnomalies } from './anomalies.js';
import { buildHistory, suggestCategory, type RuleRef } from './classify.js';
import { FIXTURE_CATEGORIES, FIXTURE_TODAY, fixtureMoves } from './fixture.js';
import { merchantKey } from './merchant.js';
import { completeMonths, incomePatterns, savingsPatterns, spendingPatterns } from './patterns.js';
import { detectRecurring, recurringChanges, savingsView, type FixedRef } from './recurring.js';

const FIXED: FixedRef[] = [{ id: 'f1', planId: 'p1', name: 'Spotify', amount: 10.99, direction: 'out', kind: 'recurring', dayOfMonth: 10, subscription: true, status: 'active' }];
const moves = fixtureMoves({ restaurantSpike: true, gymStops: '2026-09' });
const series = detectRecurring(moves, { today: FIXTURE_TODAY, fixed: FIXED });
const byName = (name: string) => series.find((row) => row.name.toLowerCase().includes(name));
const NO_BLAME = /fraud|estafa|robo|sospechos[oa] de|ileg/i;

describe('M05 — conceptos normalizados', () => {
  it('quita referencias, tarjetas, fechas y palabras del banco', () => {
    assert.equal(merchantKey('COMPRA TARJ *4521 NETFLIX.COM 11/2026'), 'netflix');
    assert.equal(merchantKey('Compra tarjeta Netflix.com 12/2026'), 'netflix');
    assert.equal(merchantKey('RECIBO 123456'), '');
    assert.equal(merchantKey('Mercadona  Valencia'), 'mercadona valencia');
  });
});

describe('M05 D — recurrencias', () => {
  it('detecta mensuales, semanales y anuales con su evidencia', () => {
    const netflix = byName('netflix');
    assert.ok(netflix);
    assert.equal(netflix.cadence, 'monthly');
    assert.equal(netflix.count, 14);
    assert.equal(netflix.evidence.level, 'alta');
    assert.equal(netflix.monthly, netflix.amount);
    assert.equal(netflix.nextEstimated, '2026-12-05');
    const market = byName('mercadona');
    assert.ok(market && market.cadence === 'weekly' && market.variableAmount);
    const insurance = byName('seguro');
    assert.ok(insurance && insurance.cadence === 'annual');
    assert.equal(insurance.status, 'unconfirmed', 'dos cargos anuales: posible, evidencia baja');
    assert.equal(insurance.evidence.level, 'baja');
    assert.equal(insurance.monthly, 26.67);
  });
  it('no duplica un fijo existente y respeta las decisiones del usuario', () => {
    assert.equal(byName('spotify')?.status, 'fixed');
    assert.equal(byName('spotify')?.fixedId, 'p1:f1');
    const decided = detectRecurring(moves, { today: FIXTURE_TODAY, fixed: [], decisions: { 'out:netflix': 'dismissed', 'out:basic fit espana': 'confirmed' } });
    assert.equal(decided.find((row) => row.key === 'out:netflix')?.status, 'dismissed');
    assert.equal(decided.find((row) => row.key === 'out:basic fit espana')?.status, 'confirmed');
  });
  it('dos movimientos parecidos no son una recurrencia; los traspasos propios tampoco', () => {
    assert.equal(byName('amazon'), undefined);
    assert.equal(byName('mediamarkt'), undefined);
    assert.equal(byName('traspaso'), undefined);
    const income = series.filter((row) => row.direction === 'in');
    assert.deepEqual(income.map((row) => row.name), ['Nomina Empresa Ejemplo']);
  });
  it('cambios: subida de precio y «sin cargos recientes» sin afirmar una baja', () => {
    const changes = recurringChanges(series, moves, FIXTURE_TODAY, [{ category: 'Salud', amount: 60 }]);
    const price = changes.find((row) => row.kind === 'price-increase' && row.seriesKey === 'out:netflix');
    assert.ok(price);
    assert.equal(price.impactMonthly, 1);
    const gym = changes.find((row) => row.kind === 'not-seen' && row.seriesKey === 'out:basic fit espana');
    assert.ok(gym);
    assert.doesNotMatch(gym.detail, /cancelad/i);
    assert.match(gym.detail, /no sabe si se ha dado de baja/);
    assert.ok(changes.some((row) => row.kind === 'budget-weight'));
  });
  it('vista de ahorro: totales, solapes y quitar hipotético, sin recomendaciones', () => {
    const view = savingsView(series, recurringChanges(series, moves, FIXTURE_TODAY), [{ name: 'Spotify', monthly: 10.99, annual: 131.88 }]);
    assert.ok(view.subscriptionsMonthly > 0);
    assert.equal(view.subscriptionsAnnual, Math.round(view.subscriptionsMonthly * 12 * 100) / 100);
    assert.ok(view.removal.every((row) => row.annual > 0));
    assert.ok(view.notes.some((text) => /no cancela/.test(text)));
  });
});

describe('M05 B — patrones con evidencia', () => {
  it('solo meses completos y la misma definición de ahorro que «Este mes»', () => {
    const months = completeMonths(moves, FIXTURE_TODAY, 12);
    assert.ok(!months.includes('2026-12'));
    const savings = savingsPatterns({ moves, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, recurring: series, planning: null });
    const nov = savings.monthly.value.find((row) => row.month === '2026-11');
    const b = monthBounds('2026-11');
    const direct = summarize(moves, { month: '2026-11', ...b }, FIXTURE_TODAY, FIXTURE_CATEGORIES);
    assert.equal(nov?.savings, direct.savings);
    assert.equal(savings.monthly.evidence.coverage.completeMonths, 12);
  });
  it('gasto: habituales, comercios, extraordinarios y tendencia', () => {
    const spend = spendingPatterns({ moves, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, recurring: series });
    assert.ok(spend.habitual.value.some((row) => row.category === 'Alimentación'), 'se agrupa por categoría principal');
    assert.ok(spend.merchants.value.some((row) => row.name.startsWith('Mercadona')));
    assert.deepEqual(spend.extraordinary.value.map((row) => row.amount), [899]);
    assert.equal(spend.seasonality.value, null);
    assert.ok(spend.seasonality.evidence.limitations.some((text) => text.includes('24 meses')));
    assert.ok(spend.trend.value && spend.trend.value.change != null);
    assert.equal(spend.weekdays.value.length, 7);
    assert.ok(Math.abs(spend.weekdays.value.reduce((s, row) => s + row.share, 0) - 1) < 0.01);
  });
  it('ingresos: sin traspasos propios ni nóminas inferidas por importe', () => {
    const income = incomePatterns({ moves, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, recurring: series });
    assert.equal(income.recurring.value.length, 1);
    assert.deepEqual(income.extraordinary.value.map((row) => row.amount), [1200]);
    assert.ok(income.variation.value && income.variation.value.average > 2400);
    assert.ok(income.recurring.evidence.limitations.some((text) => text.includes('no lo etiqueta')));
  });
  it('poco historial: lo dice', () => {
    const short = moves.filter((move) => move.date >= '2026-10-01');
    const spend = spendingPatterns({ moves: short, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, recurring: [] });
    assert.equal(spend.habitual.evidence.level, 'baja');
    assert.ok(spend.habitual.evidence.limitations.some((text) => /Menos de tres meses/.test(text)));
  });
});

describe('M05 E — anomalías', () => {
  const periodicOf = (list: typeof series) => list.filter((row) => ['quarterly', 'semiannual', 'annual'].includes(row.cadence)).map((row) => row.key.slice(4));
  const base = { moves, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, budgets: [], recurringChanges: recurringChanges(series, moves, FIXTURE_TODAY), recurringKeys: series.map((row) => row.key), periodicKeys: periodicOf(series), snapshots: [] };
  it('restaurantes por encima de lo habitual frente a meses comparables, con evidencia y sin motivo inventado', () => {
    const found = detectAnomalies(base);
    const food = found.find((row) => row.kind === 'category-spike' && row.key === 'cat:alimentacion:2026-11');
    assert.ok(food, JSON.stringify(found.map((row) => row.key)));
    assert.match(food.what, /supera en/);
    assert.equal(food.evidence.length, 3);
    for (const row of found) assert.doesNotMatch(`${row.title} ${row.what} ${row.limitations.join(' ')}`, NO_BLAME);
  });
  it('sin pico no hay aviso (variaciones normales)', () => {
    const calm = fixtureMoves({});
    const s = detectRecurring(calm, { today: FIXTURE_TODAY, fixed: [] });
    const found = detectAnomalies({ ...base, moves: calm, recurringChanges: recurringChanges(s, calm, FIXTURE_TODAY), recurringKeys: s.map((row) => row.key), periodicKeys: periodicOf(s) });
    assert.ok(!found.some((row) => row.kind === 'category-spike' || row.kind === 'spending-spike'), JSON.stringify(found.map((row) => row.key)));
  });
  it('posible duplicado, subida de recurrente, ritmo de presupuesto, efectivo y calidad', () => {
    const snapshots = [{ day: '2026-11-01', availableEur: 5000, netEur: 20000 }, { day: '2026-12-01', availableEur: 3000, netEur: 18000 }];
    const found = detectAnomalies({
      ...base, snapshots,
      budgets: [{ id: 'b1', category: 'Compras', amount: 100, spent: 80, used: 0.8, over: false }, { id: 'b2', category: 'Ocio', amount: 50, spent: 70, used: 1.4, over: true }],
      quality: { unknown: 1, uncategorized: 0, review: 0 },
    });
    const kinds = new Set(found.map((row) => row.kind));
    for (const kind of ['possible-duplicate', 'recurring-increase', 'liquidity-drop', 'incomplete-data'] as const) assert.ok(kinds.has(kind), kind);
    assert.ok(!found.some((row) => row.key.startsWith('budget-pace:b2')), 'superado lo avisa otro detector');
    const keys = found.map((row) => row.key);
    assert.equal(new Set(keys).size, keys.length, 'un hecho, una clave');
  });
  it('sin tres meses de historial no hay comparación', () => {
    const short = moves.filter((move) => move.date >= '2026-10-01');
    assert.ok(!detectAnomalies({ ...base, moves: short }).some((row) => row.kind === 'category-spike'));
  });
});

describe('M05 C — clasificación asistida', () => {
  const history = buildHistory(moves);
  const rules: RuleRef[] = [{ id: 'r1', merchantKey: 'amazon marketplace', category: 'Compras', direction: 'out', active: true }, { id: 'r2', merchantKey: 'bar pepe', category: 'Supermercado', direction: 'out', amountMin: 50, active: true }];
  it('prioridad: regla, exacta, personal, general', () => {
    assert.equal(suggestCategory({ description: 'Amazon Marketplace 99', direction: 'out' }, rules, history, FIXTURE_CATEGORIES).source, 'rule');
    const exact = suggestCategory({ description: 'COMPRA TARJ NETFLIX.COM', direction: 'out' }, rules, history, FIXTURE_CATEGORIES);
    assert.equal(exact.source, 'exact');
    assert.equal(exact.category, 'Suscripciones');
    assert.equal(suggestCategory({ description: 'BAR PEPE', amount: 20, direction: 'out' }, rules, history, FIXTURE_CATEGORIES).category, 'Restaurantes', 'la regla con rango no aplica a 20 €');
    assert.equal(suggestCategory({ description: 'BAR PEPE', amount: 80, direction: 'out' }, rules, history, FIXTURE_CATEGORIES).source, 'rule');
    const general = suggestCategory({ description: 'FARMACIA LOPEZ', direction: 'out' }, [], new Map(), FIXTURE_CATEGORIES);
    assert.equal(general.source, 'general');
    assert.equal(general.category, 'Salud');
  });
  it('no cambia el significado contable ni usa categorías archivadas o de otro sentido', () => {
    assert.equal(suggestCategory({ description: 'TRASPASO A CUENTA AHORRO', direction: 'out', kind: 'transfer' }, rules, history, FIXTURE_CATEGORIES).category, null);
    assert.equal(suggestCategory({ description: 'CINE YELMO', direction: 'out' }, [], new Map(), FIXTURE_CATEGORIES).category, null, 'Ocio está archivada');
    assert.equal(suggestCategory({ description: 'NOMINA EMPRESA', direction: 'out' }, [], new Map(), FIXTURE_CATEGORIES).category, null, 'Nómina es de ingreso');
  });
  it('un comercio con categorías mezcladas no se fuerza', () => {
    const mixed = buildHistory([
      { description: 'EL CORTE INGLES', category: 'Supermercado', cls: 'expense' },
      { description: 'EL CORTE INGLES', category: 'Compras', cls: 'expense' },
      { description: 'EL CORTE INGLES', category: 'Salud', cls: 'expense' },
    ]);
    const out = suggestCategory({ description: 'EL CORTE INGLES', direction: 'out' }, [], mixed, FIXTURE_CATEGORIES);
    assert.notEqual(out.source, 'exact');
    assert.notEqual(out.source, 'personal');
  });
});

describe('M05 — textos legibles (cifras y fechas en español)', async () => {
  const { eurText, dayText, plural } = await import('./text.js');
  it('euros con coma decimal y miles; fechas dd/mm/aaaa; plurales', () => {
    assert.equal(eurText(13.99), '13,99 €');
    assert.equal(eurText(1234.5), '1.235 €');
    assert.equal(eurText(-45.5), '−45,50 €');
    assert.equal(dayText('2026-11-05'), '05/11/2026');
    assert.equal(plural(1, 'movimiento', 'movimientos'), '1 movimiento');
  });
  it('las sugerencias y avisos no muestran decimales con punto, fechas ISO ni ids internos', () => {
    const changes = recurringChanges(series, moves, FIXTURE_TODAY, []);
    const anomalies = detectAnomalies({ moves, today: FIXTURE_TODAY, categories: FIXTURE_CATEGORIES, budgets: [], recurringChanges: changes, recurringKeys: series.map((row) => row.key), periodicKeys: [], snapshots: [], concentration: null, quality: { unknown: 1, uncategorized: 0, review: 0 } });
    const texts = [...changes.flatMap((row) => [row.detail, ...row.evidence]), ...anomalies.flatMap((row) => [row.what, ...row.evidence])];
    assert.ok(texts.length > 3);
    for (const text of texts) {
      assert.ok(!/\d\.\d{2} €/.test(text), text);
      assert.ok(!/\b\d{4}-\d{2}-\d{2}\b/.test(text), text);
      assert.ok(!/Movimiento m?\d+/.test(text), text);
    }
    assert.ok(texts.some((text) => text.includes('1 movimiento sin cambio')));
  });
});

describe('M05 — suscripciones frente a pagos recurrentes', () => {
  it('el alquiler y la compra semanal son recurrentes, no suscripciones', () => {
    const view = savingsView(series, recurringChanges(series, moves, FIXTURE_TODAY, []), [{ name: 'Spotify', monthly: 10.99, annual: 131.88 }]);
    const rent = series.find((row) => /alquiler/i.test(row.name));
    assert.ok(rent && rent.status !== 'dismissed');
    assert.ok(view.recurringMonthly >= view.subscriptionsMonthly + (rent?.monthly ?? 0) - 0.01);
    assert.ok(view.subscriptionsMonthly < 200, `suscripciones ${view.subscriptionsMonthly}`);
  });
  it('palabras completas: «dir» (gimnasio) no confunde «Dirección»', async () => {
    const { isSubscriptionLike } = await import('./recurring.js');
    assert.equal(isSubscriptionLike({ name: 'Dirección general de tráfico', category: 'Coche' }), false);
    assert.equal(isSubscriptionLike({ name: 'NETFLIX.COM', category: '' }), true);
    assert.equal(isSubscriptionLike({ name: 'Club de lectura', category: 'Suscripciones' }), true);
  });
});
