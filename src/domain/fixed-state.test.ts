import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixedOff, planMonths, type SavingsPlanInput } from './finance.ts';

/** MACROFASE 03 (2.2): la previsión del plan respeta lo omitido y lo cancelado; lo pagado sigue contando. */
function plan(recurring: SavingsPlanInput['recurring'], intervals: SavingsPlanInput['intervals'] = []): SavingsPlanInput {
  return { openingBalance: 500, startDate: '2026-10-01', targetAmount: 0, targetDate: '2027-01-31', monthlySavings: 0, recurring, intervals, plannedExpenses: [], incomes: [] };
}
const months = (input: SavingsPlanInput, label: string) =>
  planMonths(input, '2026-10-01').filter((month) => month.lines.some((line) => line.label.startsWith(label))).map((month) => month.month);

test('omitido un mes y cancelado desde una fecha: desaparece de la previsión solo ahí', () => {
  const base = { id: 'r1', name: 'Streaming', amount: 10, dayOfMonth: 5 };
  assert.deepEqual(months(plan([base]), 'Streaming'), ['2026-10', '2026-11', '2026-12', '2027-01']);
  assert.deepEqual(months(plan([{ ...base, skippedDates: ['2026-11-05'], endsOn: '2026-12-15' }]), 'Streaming'), ['2026-10', '2026-12']);
});

test('lo ya pagado no se oculta aunque se marque omitido', () => {
  assert.equal(fixedOff({ skippedDates: ['2026-11-05'], paidDates: ['2026-11-05'] }, '2026-11-05'), false);
  assert.equal(fixedOff({ skippedDates: ['2026-11-05'] }, '2026-11-05'), true);
  assert.equal(fixedOff({ endsOn: '2026-12-01' }, '2026-11-30'), false);
  assert.equal(fixedOff({ endsOn: '2026-12-01' }, '2026-12-01'), true);
  assert.equal(fixedOff({}, '2026-12-01'), false);
});

test('cada N semanas también respeta la cancelación', () => {
  const gym = { id: 'i1', name: 'Gimnasio', amount: 20, everyWeeks: 4, startDate: '2026-10-02', endsOn: '2026-11-15' };
  // 2 y 30 de octubre; el 27 de noviembre ya está cancelado.
  assert.deepEqual(months(plan([], [gym]), 'Gimnasio'), ['2026-10']);
  const lines = planMonths(plan([], [gym]), '2026-10-01').flatMap((month) => month.lines.filter((line) => line.label.startsWith('Gimnasio')).map((line) => line.day));
  assert.deepEqual(lines, ['2026-10-02', '2026-10-30']);
});
