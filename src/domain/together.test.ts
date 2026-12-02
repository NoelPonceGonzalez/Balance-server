import { test } from 'node:test';
import assert from 'node:assert/strict';
import { partialPayment, positions, preservesNets, sharedBudget, simplifyDebts, splitShares } from './together.js';

const ORDER = ['ana', 'bea', 'carl'];
const sharesOf = (result: ReturnType<typeof splitShares>) => (result.ok ? Object.fromEntries(result.shares) : result.error);

test('a partes iguales: el céntimo que sobra va a los primeros del grupo, siempre igual', () => {
  assert.deepEqual(sharesOf(splitShares(1000, { mode: 'equal' }, ORDER)), { ana: 334, bea: 333, carl: 333 });
  assert.deepEqual(sharesOf(splitShares(1001, { mode: 'equal' }, ORDER)), { ana: 334, bea: 334, carl: 333 });
  assert.deepEqual(sharesOf(splitShares(1001, { mode: 'equal', among: ['carl', 'bea'] }, ORDER)), { bea: 501, carl: 500 });
  assert.deepEqual(sharesOf(splitShares(1000, { mode: 'equal', among: ['zoe'] }, ORDER)), { ana: 334, bea: 333, carl: 333 });
  assert.equal(splitShares(0, { mode: 'equal' }, ORDER).ok, false);
});

test('importes fijos: tienen que sumar exactamente el gasto', () => {
  assert.deepEqual(sharesOf(splitShares(1000, { mode: 'amounts', values: { ana: 7, bea: 3 } }, ORDER)), { ana: 700, bea: 300 });
  assert.match(String(sharesOf(splitShares(1000, { mode: 'amounts', values: { ana: 7, bea: 2.99 } }, ORDER))), /suman 9.99/);
  assert.equal(splitShares(1000, { mode: 'amounts', values: { zoe: 10 } }, ORDER).ok, false);
  assert.equal(splitShares(1000, { mode: 'amounts', values: { ana: -1, bea: 11 } }, ORDER).ok, false);
});

test('porcentajes: mayor resto, empates por orden del grupo, suma exacta', () => {
  assert.deepEqual(sharesOf(splitShares(1000, { mode: 'percent', values: { ana: 33.33, bea: 33.33, carl: 33.34 } }, ORDER)), { ana: 333, bea: 333, carl: 334 });
  assert.deepEqual(sharesOf(splitShares(100, { mode: 'percent', values: { ana: 50, bea: 25, carl: 25 } }, ORDER)), { ana: 50, bea: 25, carl: 25 });
  const odd = splitShares(1, { mode: 'percent', values: { ana: 50, bea: 50 } }, ORDER);
  assert.deepEqual(sharesOf(odd), { ana: 1, bea: 0 });
  assert.equal(splitShares(1000, { mode: 'percent', values: { ana: 50, bea: 40 } }, ORDER).ok, false);
  for (const amount of [1, 7, 99, 1000, 12345]) {
    const result = splitShares(amount, { mode: 'percent', values: { ana: 20, bea: 30, carl: 50 } }, ORDER);
    assert.ok(result.ok && [...result.shares.values()].reduce((a, b) => a + b, 0) === amount);
  }
});

test('pago parcial: se separa lo informado del resto y no se puede pagar de más', () => {
  assert.deepEqual(partialPayment(5000, 2000), { ok: true, reported: 2000, remaining: 3000 });
  assert.deepEqual(partialPayment(5000, 5000), { ok: true, reported: 5000, remaining: 0 });
  assert.equal(partialPayment(5000, 5001).ok, false);
  assert.equal(partialPayment(5000, 0).ok, false);
});

test('pagador frente a parte, y simplificación que conserva los saldos', () => {
  const a = splitShares(9000, { mode: 'equal' }, ORDER);
  const b = splitShares(3000, { mode: 'percent', values: { bea: 50, carl: 50 } }, ORDER);
  assert.ok(a.ok && b.ok);
  const pos = positions(ORDER, [{ paidBy: 'ana', shares: a.shares }, { paidBy: 'bea', shares: b.shares }], [{ paidBy: 'ana', amount: 9000 }, { paidBy: 'bea', amount: 3000 }]);
  assert.deepEqual(pos.map((p) => [p.id, p.paid, p.share, p.net]), [['ana', 9000, 3000, 6000], ['bea', 3000, 4500, -1500], ['carl', 0, 4500, -4500]]);
  const proposal = simplifyDebts(pos);
  assert.deepEqual(proposal, [{ fromId: 'carl', toId: 'ana', amount: 4500 }, { fromId: 'bea', toId: 'ana', amount: 1500 }]);
  assert.equal(preservesNets(pos, proposal), true);
  assert.equal(preservesNets(pos, [{ fromId: 'carl', toId: 'ana', amount: 4500 }]), false);
  assert.equal(pos.reduce((sum, p) => sum + p.net, 0), 0);
});

test('presupuesto compartido: confirmado frente a pendiente, y lo que no cuenta fuera', () => {
  const rows = sharedBudget([{ category: 'Comida', amount: 100 }], [
    { category: 'Comida', amount: 60, pending: false, counts: true },
    { category: 'Comida', amount: 50, pending: true, counts: true },
    { category: 'Comida', amount: 500, pending: false, counts: false },
    { category: '', amount: 10, pending: false, counts: true },
  ]);
  assert.deepEqual(rows.find((row) => row.category === 'Comida'), { category: 'Comida', budget: 10000, confirmed: 6000, pending: 5000, left: -1000, over: true });
  assert.deepEqual(rows.find((row) => row.category === 'Otro'), { category: 'Otro', budget: null, confirmed: 1000, pending: 0, left: null, over: false });
});
