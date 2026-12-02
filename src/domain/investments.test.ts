import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concentration, incomeKind, maxDrawdown, portfolioMetrics, positionMetrics, twr, volatility, weights, xirr, type InvestMove, type PositionInput } from './investments.ts';

const close = (actual: number | null, expected: number, digits = 6) => {
  assert.ok(actual != null && Number.isFinite(actual), `esperaba un número, llegó ${actual}`);
  assert.ok(Math.abs((actual as number) - expected) < 10 ** -digits, `${actual} ≠ ${expected}`);
};

test('XIRR: ejemplo de referencia de la hoja de cálculo (37,3362535 %)', () => {
  const result = xirr([
    { date: '2008-01-01', amount: -10_000 },
    { date: '2008-03-01', amount: 2_750 },
    { date: '2008-10-30', amount: 4_250 },
    { date: '2009-02-15', amount: 3_250 },
    { date: '2009-04-01', amount: 2_750 },
  ]);
  assert.equal(result.status, 'ok');
  close(result.annual, 0.373362535, 7);
  assert.equal(result.short, false);
});

test('XIRR: un año exacto al 10 % y fechas repetidas sumadas', () => {
  close(xirr([{ date: '2025-01-01', amount: -1_000 }, { date: '2026-01-01', amount: 1_100 }]).annual, 0.1, 8);
  const split = xirr([{ date: '2025-01-01', amount: -600 }, { date: '2025-01-01', amount: -400 }, { date: '2026-01-01', amount: 1_100 }]);
  close(split.annual, 0.1, 8);
});

test('XIRR: sin cambio de signo, sin solución, varias soluciones, vacío', () => {
  assert.equal(xirr([{ date: '2025-01-01', amount: -100 }, { date: '2025-06-01', amount: -50 }]).status, 'no_sign_change');
  // 100 − 300·v + 250·v² no tiene raíz real.
  assert.equal(xirr([{ date: '2024-01-01', amount: 100 }, { date: '2024-12-31', amount: -300 }, { date: '2025-12-31', amount: 250 }]).status, 'no_solution');
  // −100 + 230·v − 132·v²: raíces en 10 % y 20 %. No se elige ninguna.
  assert.equal(xirr([{ date: '2024-01-01', amount: -100 }, { date: '2024-12-31', amount: 230 }, { date: '2025-12-31', amount: -132 }]).status, 'multiple');
  assert.equal(xirr([]).status, 'empty');
  assert.equal(xirr([{ date: '2025-01-01', amount: -100 }, { date: '2025-01-01', amount: 100 }]).status, 'empty');
  const nan = xirr([{ date: '2025-01-01', amount: Number.NaN }, { date: '2025-02-01', amount: 5 }]);
  assert.equal(nan.annual, null);
});

test('XIRR: periodo corto y resultado extremo se marcan; la del periodo es la real', () => {
  const short = xirr([{ date: '2026-01-01', amount: -100 }, { date: '2026-01-31', amount: 101 }]);
  assert.equal(short.status, 'ok');
  assert.equal(short.short, true);
  close(short.periodReturn, 0.01, 8);
  const wild = xirr([{ date: '2026-01-01', amount: -100 }, { date: '2026-01-11', amount: 150 }]);
  assert.equal(wild.extreme, true);
  close(wild.periodReturn, 0.5, 8);
});

test('TWR exacto: aportación y retirada no cuentan como rentabilidad', () => {
  const result = twr(
    [
      { date: '2026-01-01', value: 100 },
      { date: '2026-01-02', value: 110 },
      { date: '2026-01-03', value: 220 },
      { date: '2026-01-04', value: 160 },
    ],
    [
      { date: '2026-01-03', amount: 100 },
      { date: '2026-01-04', amount: -50 },
    ],
  );
  // r1 = 10 %, r2 = (220 − 100) / 110 − 1, r3 = (160 + 50) / 220 − 1
  const expected = 1.1 * (120 / 110) * (210 / 220) - 1;
  assert.equal(result.status, 'exact');
  close(result.cumulative, expected, 10);
  assert.equal(result.annual, null);
  assert.equal(result.subperiods.length, 3);
});

test('TWR: flujo en un día sin foto → Dietz modificado, marcado como estimación', () => {
  const result = twr(
    [
      { date: '2026-01-01', value: 1_000 },
      { date: '2026-01-11', value: 2_100 },
    ],
    [{ date: '2026-01-06', amount: 1_000 }],
  );
  assert.equal(result.status, 'estimate');
  // (2100 − 1000 − 1000) / (1000 + 1000·0,5)
  close(result.cumulative, 100 / 1_500, 10);
  assert.equal(result.subperiods[0].method, 'dietz');
});

test('TWR: cartera que empieza vacía, huecos y cobertura insuficiente', () => {
  const fromEmpty = twr(
    [
      { date: '2026-01-01', value: 0 },
      { date: '2026-01-02', value: 500 },
      { date: '2026-01-03', value: 550 },
    ],
    [{ date: '2026-01-02', amount: 500 }],
  );
  close(fromEmpty.cumulative, 0.1, 10);
  assert.equal(twr([{ date: '2026-01-01', value: 100 }], []).status, 'insufficient');
  // Sin flujos, un día sin dato en medio no importa: la rentabilidad del tramo largo es exacta.
  const skipped = twr([{ date: '2026-01-01', value: 100 }, { date: '2026-01-02', value: null }, { date: '2026-03-01', value: 120 }], []);
  assert.equal(skipped.status, 'exact');
  close(skipped.cumulative, 0.2, 10);
  // Valores imposibles: no se encadena nada.
  const holes = twr([{ date: '2026-01-01', value: 100 }, { date: '2026-03-01', value: -5 }, { date: '2026-03-02', value: 10 }], []);
  assert.equal(holes.status, 'insufficient');
  assert.equal(holes.cumulative, null);
  // Un movimiento de valor desconocido corta su tramo (hueco), no se adivina.
  const unknown = twr([{ date: '2026-01-01', value: 100 }, { date: '2026-01-02', value: 150 }, { date: '2026-03-01', value: 160 }], [], ['2026-01-02']);
  assert.equal(unknown.subperiods[0].method, 'gap');
  assert.equal(unknown.status, 'estimate');
  close(unknown.cumulative, 160 / 150 - 1, 10);
});

test('TWR de más de un año se anualiza; volatilidad y caída máxima', () => {
  const points = [];
  let value = 100;
  for (let day = 0; day <= 400; day += 1) {
    const date = new Date(Date.UTC(2025, 0, 1 + day)).toISOString().slice(0, 10);
    value *= day % 2 === 0 ? 1.01 : 0.995;
    points.push({ date, value });
  }
  const result = twr(points, []);
  assert.equal(result.status, 'exact');
  assert.ok(result.annual != null && result.annual > 0);
  const vol = volatility(result);
  assert.ok(vol != null && vol > 0);
  assert.equal(volatility(twr(points.slice(0, 10), [])), null);
  close(maxDrawdown([{ value: 1 }, { value: 1.2 }, { value: 0.9 }, { value: 1.3 }]), 0.25, 10);
  assert.equal(maxDrawdown([{ value: 1 }]), null);
});

const position = (partial: Partial<PositionInput> = {}): PositionInput => ({ id: 'h', name: 'ETF', accountId: 'a', assetClass: 'etf', currency: 'EUR', quantity: 15, valueEur: 1_800, costEur: 1_500, ...partial });
const move = (partial: Partial<InvestMove>): InvestMove => ({ id: Math.random().toString(36), type: 'buy', date: '2025-01-01', eur: 0, holdingId: 'h', quantity: null, ...partial });

test('posición: dos tandas, venta parcial, dividendo con retención y comisiones', () => {
  const moves = [
    move({ type: 'buy', date: '2025-01-01', eur: 1_000, quantity: 10, feeEur: 2 }),
    move({ type: 'buy', date: '2025-06-01', eur: 1_000, quantity: 10 }),
    move({ type: 'sell', date: '2025-09-01', eur: 600, quantity: 5, costOfSoldEur: 500 }),
    move({ type: 'reward', date: '2025-12-01', eur: 40, category: 'Dividendo', withholdingEur: 10 }),
    move({ type: 'buy', holdingId: 'otra', eur: 9_999, quantity: 1 }),
  ];
  const metrics = positionMetrics(position(), moves, '2026-01-01');
  assert.equal(metrics.reconciled, true);
  assert.equal(metrics.buysEur, 2_000);
  assert.equal(metrics.sellsEur, 600);
  assert.equal(metrics.realizedEur, 100);
  assert.equal(metrics.unrealizedEur, 300);
  close(metrics.unrealizedPct, 0.2, 10);
  assert.equal(metrics.dividendsEur, 40);
  assert.equal(metrics.withholdingEur, 10);
  assert.equal(metrics.feesInsideEur, 2);
  // 100 realizado + 300 latente + 40 dividendo; la comisión ya estaba en la compra.
  assert.equal(metrics.totalEur, 440);
  close(metrics.totalPct, 0.22, 10);
  assert.equal(metrics.xirr?.status, 'ok');
  assert.equal(metrics.flows.length, 5);
});

test('posición: coste desconocido y cantidad sin explicar no dan rentabilidad inventada', () => {
  const unknown = positionMetrics(position({ costEur: null }), [move({ type: 'buy', eur: 1_000, quantity: 15 })], '2026-01-01');
  assert.equal(unknown.unrealizedEur, null);
  assert.equal(unknown.unrealizedPct, null);
  assert.equal(unknown.totalEur, null);
  assert.ok(unknown.missing.includes('Coste de adquisición desconocido'));
  const manual = positionMetrics(position(), [move({ type: 'buy', eur: 1_000, quantity: 5 })], '2026-01-01');
  assert.equal(manual.reconciled, false);
  assert.equal(manual.xirr, null);
  assert.deepEqual(manual.flows, []);
  const noCostSale = positionMetrics(position({ quantity: 0, valueEur: 0, costEur: 0 }), [move({ type: 'buy', eur: 100, quantity: 1 }), move({ type: 'sell', eur: 120, quantity: 1, costOfSoldEur: null })], '2026-01-01');
  assert.equal(noCostSale.realizedEur, null);
});

test('conjunto: comisión aparte resta, cobros sin pieza suman y la XIRR dice qué cubre', () => {
  const covered = positionMetrics(position(), [move({ type: 'buy', eur: 1_500, quantity: 15, date: '2025-01-01' })], '2026-01-01');
  const partial = positionMetrics(position({ id: 'x', name: 'Acción a mano', valueEur: 200, costEur: 150, quantity: 2 }), [], '2026-01-01');
  const both = portfolioMetrics([covered, partial], [{ date: '2025-03-01', amount: 5 }], [{ date: '2025-06-01', eur: 12, kind: 'interest' }], '2026-01-01');
  assert.equal(both.valueEur, 2_000);
  assert.equal(both.unrealizedEur, 350);
  assert.equal(both.interestEur, 12);
  assert.equal(both.standaloneFeesEur, 5);
  assert.equal(both.totalEur, 350 + 12 - 5);
  assert.deepEqual(both.excludedFromXirr, ['Acción a mano']);
  close(both.xirrCoverage, 0.9, 10);
  // Solo la posición cubierta: 1.500 → 1.800 en un año.
  close(both.xirr.annual, 0.2, 6);
  const alone = portfolioMetrics([covered], [{ date: '2025-03-01', amount: 5 }], [], '2026-01-01');
  assert.equal(alone.excludedFromXirr.length, 0);
  assert.ok((alone.xirr.annual as number) < 0.2);
});

test('pesos y concentración con valor desconocido aparte', () => {
  const result = weights([
    { key: 'a', label: 'A', eur: 600 },
    { key: 'b', label: 'B', eur: 300 },
    { key: 'a', label: 'A', eur: 100 },
    { key: 'c', label: 'C', eur: null },
  ]);
  assert.equal(result.total, 1_000);
  assert.equal(result.unknown, 1);
  assert.deepEqual(result.rows.map((row) => [row.key, row.share]), [['a', 0.7], ['b', 0.3]]);
  assert.deepEqual(concentration(result.rows), { top1: 0.7, top5: 1, count: 2 });
  assert.deepEqual(concentration([]), { top1: null, top5: null, count: 0 });
  assert.equal(incomeKind('Intereses'), 'interest');
  assert.equal(incomeKind('Dividendo'), 'dividend');
  assert.equal(incomeKind('Staking'), 'reward');
});
