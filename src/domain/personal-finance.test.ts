import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetStatus, categoryKey, compareMonths, equivalentCost, evolution, monthSummary, occurrences, type CategoryNode, type FixedItem, type PfMove } from './personal-finance.ts';
import { classifyMovement } from './flows.ts';

let n = 0;
function mv(type: string, date: string, eur: number | null, category = '', extra: Partial<PfMove> = {}, invest = false, counterInvest: boolean | null = null): PfMove {
  n += 1;
  return { id: `m${n}`, type, date, eur, category, accountId: invest ? 'broker' : 'bank', cls: classifyMovement({ type, category, investAccount: invest, counterInvest }), ...extra };
}

const cats: CategoryNode[] = [
  { name: 'Alimentación', parent: null, kind: 'expense', archived: false },
  { name: 'Supermercado', parent: 'Alimentación', kind: 'expense', archived: false },
  { name: 'Restaurantes', parent: 'Alimentación', kind: 'expense', archived: true },
];

const month = [
  mv('income', '2026-11-01', 2_000, 'Nómina'),
  mv('expense', '2026-11-03', 60, 'Supermercado'),
  mv('expense', '2026-11-30', 240, 'Alimentación', { period: { kind: 'month', from: '2026-11-01', to: '2026-11-30' } }),
  mv('expense', '2026-11-12', 45, 'Restaurantes'),
  mv('income', '2026-11-14', 20, 'Devolución · Alimentación'),
  mv('transfer', '2026-11-05', 500, '', {}, false, false),
  mv('adjustment', '2026-11-06', 15),
  mv('buy', '2026-11-07', 300, '', {}, true),
  mv('transfer', '2026-11-07', 400, '', { investDirection: 1 }, false, true),
  mv('reward', '2026-11-20', 12, 'Dividendo', {}, true),
  mv('expense', '2026-11-25', 350, 'Amortización hipoteca'),
  mv('expense', '2026-11-26', 90, 'Intereses préstamo'),
  mv('expense', '2026-11-27', null, 'Viajes'),
];

test('mes: gasto individual, agrupado, ingreso, devolución, traspaso, corrección, compra de inversión', () => {
  const summary = monthSummary(month, '2026-11', '2026-12-02', cats);
  assert.equal(summary.complete, true);
  assert.equal(summary.income, 2_000);
  // 60 + 240 + 45 + 90 (intereses sí son gasto); la amortización (350) es financiación.
  assert.equal(summary.expenses, 435);
  assert.equal(summary.refunds, 20);
  assert.equal(summary.spending, 415);
  assert.equal(summary.savings, 1_585);
  assert.equal(summary.savingsRate, 1_585 / 2_000);
  assert.equal(summary.financing, 350);
  assert.equal(summary.invested, 400);
  assert.equal(summary.investmentIncome, 12);
  assert.deepEqual(summary.internal, { count: 1, eur: 500 });
  assert.equal(summary.adjustments.count, 1);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.groupedCount, 1);
  // Subcategorías (también la archivada) bajo Alimentación, menos la devolución: 60 + 240 + 45 − 20.
  const food = summary.byCategory.find((row) => row.key === categoryKey('Alimentación'))!;
  assert.equal(food.eur, 325);
  assert.equal(food.grouped, 1);
});

test('presupuesto excedido, sin gastos y fuera de su vigencia', () => {
  const summary = monthSummary(month, '2026-11', '2026-12-02', cats);
  const rows = budgetStatus(
    [
      { id: 'a', category: 'Alimentación', amount: 300, from: '2026-01', to: null },
      { id: 'b', category: 'Ocio', amount: 100, from: '2026-11', to: '2026-11' },
      { id: 'c', category: 'Viajes', amount: 50, from: '2026-12', to: null },
    ],
    summary,
    cats,
  );
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].spent, rows[0].over, rows[0].overBy, rows[0].remaining], [325, true, 25, -25]);
  assert.deepEqual([rows[1].spent, rows[1].over, rows[1].used], [0, false, 0]);
});

test('sin ingresos no hay tasa de ahorro engañosa', () => {
  const summary = monthSummary([mv('expense', '2026-10-02', 50, 'Ocio')], '2026-10', '2026-12-02');
  assert.equal(summary.savingsRate, null);
  assert.equal(summary.savings, -50);
});

test('mes en curso se compara a misma fecha y se detecta el gasto extraordinario', () => {
  const moves = [
    mv('expense', '2026-10-03', 100, 'Ocio'),
    mv('expense', '2026-10-25', 900, 'Ocio'),
    mv('expense', '2026-11-02', 100, 'Ocio'),
    mv('expense', '2026-11-05', 800, 'Viajes', { description: 'Billetes' }),
  ];
  const result = compareMonths(moves, '2026-11', '2026-11-10', []);
  assert.equal(result.basis, 'same-days');
  assert.equal(result.current.elapsedDays, 10);
  assert.equal(result.previous.to, '2026-10-10');
  assert.equal(result.previous.spending, 100);
  assert.equal(result.spendingDelta, 800);
  assert.equal(result.largest?.description, 'Billetes');
  assert.equal(result.largest?.explainsIncrease, true);
  const full = compareMonths(moves, '2026-11', '2026-12-02', []);
  assert.equal(full.basis, 'full');
  assert.equal(full.previous.spending, 1_000);
});

test('evolución mensual marca los meses en curso', () => {
  const rows = evolution(month, '2026-12', 3, '2026-12-02');
  assert.deepEqual(rows.map((row) => [row.month, row.complete]), [['2026-10', true], ['2026-11', true], ['2026-12', false]]);
  assert.equal(rows[1].savings, monthSummary(month, '2026-11', '2026-12-02').savings);
});

const fixed = (partial: Partial<FixedItem>): FixedItem => ({ id: 'f', kind: 'recurring', name: 'Netflix', amount: 12.99, direction: 'out', dayOfMonth: 31, paidDates: [], skippedDates: [], cancelledFrom: null, ...partial });

test('recurrencias: previsto, pendiente, confirmado, omitido y cancelado', () => {
  const item = fixed({ paidDates: ['2026-09-30'], skippedDates: ['2026-10-31'], cancelledFrom: '2026-12-15' });
  const rows = occurrences(item, '2026-01-01', new Set(['recurring:f:2026-11-30']), '2026-09-01', '2027-01-31', '2026-12-02');
  assert.deepEqual(rows, [
    { date: '2026-09-30', status: 'confirmed' },
    { date: '2026-10-31', status: 'skipped' },
    { date: '2026-11-30', status: 'confirmed' },
    { date: '2026-12-31', status: 'cancelled' },
    { date: '2027-01-31', status: 'cancelled' },
  ]);
  const pending = occurrences(fixed({ dayOfMonth: 1 }), '2026-01-01', new Set(), '2026-12-01', '2026-12-31', '2026-12-02');
  assert.deepEqual(pending, [{ date: '2026-12-01', status: 'pending' }]);
  const future = occurrences(fixed({ dayOfMonth: 15 }), '2027-01-01', new Set(), '2026-12-01', '2027-01-31', '2026-12-02');
  assert.deepEqual(future, [{ date: '2027-01-15', status: 'expected' }]);
});

test('cada N semanas desde su inicio y coste equivalente', () => {
  const gym = fixed({ id: 'g', kind: 'interval', everyWeeks: 2, startDate: '2026-11-02', dayOfMonth: undefined, amount: 20 });
  const rows = occurrences(gym, '2026-01-01', new Set(), '2026-11-10', '2026-12-31', '2026-12-02');
  assert.deepEqual(rows.map((row) => row.date), ['2026-11-16', '2026-11-30', '2026-12-14', '2026-12-28']);
  assert.deepEqual(equivalentCost({ kind: 'recurring', amount: 12.99 }), { monthly: 12.99, annual: 155.88 });
  const every = equivalentCost({ kind: 'interval', amount: 20, everyWeeks: 2 });
  assert.equal(every.annual, 521.79);
  assert.equal(every.monthly, 43.48);
});
