import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capacity, emergencyFund, goalProgress, monthsUntil, projectDate, requiredMonthly, reserves, scenarios, type GoalInput } from './planning.ts';

const goal = (partial: Partial<GoalInput> = {}): GoalInput => ({
  id: 'g', name: 'Coche', goalType: 'vehicle', status: 'active', priority: null, targetAmount: 12_000, targetDate: '2027-12-01',
  accumulated: 3_000, accumulatedSource: 'accounts', monthlySavings: 500, contributedConfirmed: 2_000, extraordinaryConfirmed: 0,
  contributionsExpected: 6_000, accountIds: ['a'], ...partial,
});

test('meses hasta la fecha y aportación necesaria (independiente: 9.000 € en 12 meses = 750 €)', () => {
  assert.equal(monthsUntil('2026-12-02', '2027-12-01'), 11);
  assert.equal(monthsUntil('2026-12-02', '2027-12-02'), 12);
  assert.equal(monthsUntil('2026-12-02', '2026-11-30'), 0);
  assert.equal(requiredMonthly(9_000, '2026-12-02', '2027-12-02'), 750);
  // Fecha imposible (hoy o pasada): no hay aportación que valga.
  assert.equal(requiredMonthly(9_000, '2026-12-02', '2026-12-02'), null);
  assert.equal(requiredMonthly(0, '2026-12-02', '2027-12-02'), 0);
});

test('fecha estimada: sin aportación nunca; con extraordinaria, antes; con rentabilidad escrita, simulación', () => {
  assert.deepEqual(projectDate(9_000, 0, '2026-12-02'), { date: null, months: null });
  assert.deepEqual(projectDate(9_000, 500, '2026-12-02'), { date: '2028-06-02', months: 18 });
  assert.deepEqual(projectDate(9_000, 500, '2026-12-02', 3_000), { date: '2027-12-02', months: 12 });
  assert.deepEqual(projectDate(-5, 500, '2026-12-02'), { date: '2026-12-02', months: 0 });
  const withReturn = projectDate(9_000, 500, '2026-12-02', 0, 0.05);
  assert.ok((withReturn.months as number) <= 18);
  // Anualidad: 9.000 en 12 meses al 6 % anual → menos que 750 al mes.
  const pmt = requiredMonthly(9_000, '2026-12-02', '2027-12-02', 0.06) as number;
  assert.ok(pmt < 750 && pmt > 720);
});

test('progreso: sin aportaciones, alcanzado, vencido, por detrás, en pausa y sin dato', () => {
  const today = '2026-12-02';
  assert.equal(goalProgress(goal({ monthlySavings: 0 }), today).state, 'no-contribution');
  const reached = goalProgress(goal({ accumulated: 12_500 }), today);
  assert.deepEqual([reached.state, reached.pct, reached.remaining], ['reached', 1, 0]);
  const overdue = goalProgress(goal({ targetDate: '2026-11-01' }), today);
  assert.deepEqual([overdue.state, overdue.requiredMonthly], ['overdue', null]);
  const behind = goalProgress(goal(), today);
  // 9.000 en 11 meses = 818,18 > 500.
  assert.deepEqual([behind.state, behind.requiredMonthly, behind.onPace], ['behind', 818.18, false]);
  assert.equal(goalProgress(goal({ monthlySavings: 900 }), today).state, 'on-track');
  assert.equal(goalProgress(goal({ status: 'paused' }), today).state, 'paused');
  const unknown = goalProgress(goal({ accumulated: null, accumulatedSource: 'none' }), today);
  assert.deepEqual([unknown.state, unknown.pct], ['no-data', null]);
});

test('escenarios: no escriben nada, comparan con el actual y la rentabilidad va marcada', () => {
  const rows = scenarios({ remaining: 9_000, today: '2026-12-02', monthly: 500, targetDate: '2027-12-02', deltaMonthly: 100, extra: 1_000, newDate: '2028-12-02', annualReturn: 0.04 });
  const by = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.equal(by.current.finishMonths, 18);
  assert.equal(by.more.finishMonths, 15);
  assert.equal(by.more.monthsVsCurrent, -3);
  assert.equal(by.less.finishMonths, 23);
  assert.equal(by.extra.finishMonths, 16);
  assert.equal(by.date.requiredMonthly, 375);
  assert.equal(by.return.simulation, true);
  assert.equal(by.current.simulation, false);
  const zero = scenarios({ remaining: 1_000, today: '2026-12-02', monthly: 0, targetDate: '2027-12-02', deltaMonthly: 50 });
  assert.equal(zero[0].finishDate, null);
  assert.equal(zero[2].monthly, 0);
});

test('fondo de emergencia: meses de gasto esencial, cobertura e historial insuficiente', () => {
  const months = [{ month: '2026-09', essential: 1_000 }, { month: '2026-10', essential: 1_200 }, { month: '2026-11', essential: 1_100 }];
  const view = emergencyFund({ months, targetMonths: 6, manualTarget: null, current: 3_300 });
  assert.deepEqual([view.essentialMonthly, view.target, view.coverageMonths, view.gap, view.enoughData], [1_100, 6_600, 3, 3_300, true]);
  const short = emergencyFund({ months: months.slice(0, 2), targetMonths: 6, manualTarget: null, current: 500 });
  assert.deepEqual([short.target, short.enoughData], [null, false]);
  const manual = emergencyFund({ months: [], targetMonths: 6, manualTarget: 5_000, current: 1_000 });
  assert.deepEqual([manual.mode, manual.target, manual.gap, manual.coverageMonths], ['manual', 5_000, 4_000, null]);
});

test('capacidad: histórico frente a lo comprometido; sin datos no hay veredicto', () => {
  const history = [{ month: '2026-09', savings: 700 }, { month: '2026-10', savings: 500 }, { month: '2026-11', savings: 600 }];
  assert.equal(capacity({ history, committedMonthly: 500, requiredMonthly: 0, fixedMonthly: 80, availableCash: 4_000 }).verdict, 'comfortable');
  assert.equal(capacity({ history, committedMonthly: 580, requiredMonthly: 0, fixedMonthly: 0, availableCash: null }).verdict, 'tight');
  assert.equal(capacity({ history, committedMonthly: 500, requiredMonthly: 900, fixedMonthly: 0, availableCash: null }).verdict, 'insufficient');
  assert.equal(capacity({ history: history.slice(0, 2), committedMonthly: 100, requiredMonthly: 0, fixedMonthly: 0, availableCash: 1e6 }).verdict, 'unknown');
});

test('reservas: varias metas en la misma cuenta, exceso avisado y sin crear dinero', () => {
  const result = reserves(
    [{ id: 'a', name: 'Ahorro', balanceEur: 5_000 }, { id: 'b', name: 'Otra', balanceEur: 2_000 }, { id: 'c', name: 'Sin metas', balanceEur: 9_999 }],
    [
      { id: 'g1', name: 'Coche', accountIds: ['a'], accumulated: 3_500, targetAmount: 10_000 },
      { id: 'g2', name: 'Viaje', accountIds: ['a'], accumulated: 2_000, targetAmount: 1_800 },
      { id: 'g3', name: 'Fondo', accountIds: ['b'], accumulated: 2_000, targetAmount: 6_000 },
    ],
    7_000,
  );
  const shared = result.rows.find((row) => row.accountId === 'a')!;
  assert.deepEqual(shared.goals.map((goal) => goal.amount), [3_500, 1_800]);
  assert.equal(shared.over, true);
  assert.deepEqual(result.shared, ['Ahorro']);
  // Reservado total nunca pasa del saldo de cada cuenta: 5.000 + 2.000.
  assert.equal(result.reservedTotal, 7_000);
  assert.equal(result.rows.some((row) => row.accountId === 'c'), false);
});

test('fechas de aportación: el día elegido o el último del mes, después del inicio', async () => {
  const { savingsDates } = await import('./planning.ts');
  assert.deepEqual(savingsDates({ startDate: '2026-11-30', savingsDay: 31 }, '2026-11-01', '2027-02-28'), ['2026-12-31', '2027-01-31', '2027-02-28']);
  assert.deepEqual(savingsDates({ startDate: '2026-01-01', savingsDay: 5 }, '2026-12-01', '2026-12-31'), ['2026-12-05']);
  assert.deepEqual(savingsDates({ startDate: '2026-12-05', savingsDay: 5 }, '2026-12-01', '2026-12-31'), []);
});
