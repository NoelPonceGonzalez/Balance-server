import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodDays, periodProblem, periodsOverlap } from './period.ts';

test('periodDays cuenta días naturales y rechaza fechas que no existen', () => {
  assert.equal(periodDays('2026-11-30', '2026-12-06'), 7);
  assert.equal(periodDays('2026-12-01', '2026-12-01'), 1);
  assert.equal(periodDays('2026-02-30', '2026-03-01'), null);
  assert.equal(periodDays('2026-1-1', '2026-01-02'), null);
});

test('periodProblem: semana, mes y fechas', () => {
  assert.equal(periodProblem({ kind: 'week', from: '2026-11-30', to: '2026-12-06' }, '2026-12-02', 'expense'), null);
  assert.match(periodProblem({ kind: 'week', from: '2026-11-30', to: '2026-12-05' }, '2026-12-02', 'expense')!, /7 días/);
  assert.equal(periodProblem({ kind: 'month', from: '2026-02-01', to: '2026-02-28' }, '2026-02-28', 'income'), null);
  assert.match(periodProblem({ kind: 'month', from: '2026-02-02', to: '2026-02-28' }, '2026-02-28', 'income')!, /día 1/);
  assert.match(periodProblem({ kind: 'month', from: '2026-02-01', to: '2026-03-01' }, '2026-03-01', 'income')!, /día 1/);
  assert.equal(periodProblem({ kind: 'custom', from: '2026-01-01', to: '2026-12-31' }, '2026-12-31', 'expense'), null);
  assert.match(periodProblem({ kind: 'custom', from: '2025-01-01', to: '2026-12-31' }, '2026-12-31', 'expense')!, /un año/);
  assert.match(periodProblem({ kind: 'custom', from: '2026-12-05', to: '2026-12-01' }, '2026-12-05', 'expense')!, /empezar antes/);
});

test('periodProblem: la fecha contable no puede ir antes del periodo; sí dentro o después', () => {
  const week = { kind: 'week' as const, from: '2026-11-30', to: '2026-12-06' };
  assert.match(periodProblem(week, '2026-11-29', 'expense')!, /anterior/);
  assert.equal(periodProblem(week, '2026-11-30', 'expense'), null);
  assert.equal(periodProblem(week, '2026-12-20', 'expense'), null);
});

test('periodProblem: solo ingresos y gastos', () => {
  const week = { kind: 'week' as const, from: '2026-11-30', to: '2026-12-06' };
  for (const type of ['transfer', 'buy', 'sell', 'adjustment', 'fee']) assert.ok(periodProblem(week, '2026-12-01', type));
  assert.match(periodProblem({ kind: 'year' as never, from: '2026-01-01', to: '2026-12-31' }, '2026-12-31', 'expense')!, /semana, un mes/);
});

test('periodsOverlap incluye extremos', () => {
  assert.equal(periodsOverlap({ from: '2026-11-01', to: '2026-11-30' }, { from: '2026-11-30', to: '2026-12-06' }), true);
  assert.equal(periodsOverlap({ from: '2026-11-01', to: '2026-11-29' }, { from: '2026-11-30', to: '2026-12-06' }), false);
});
