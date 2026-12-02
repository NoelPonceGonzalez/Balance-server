/**
 * MACROFASE 03 (E) — Invariantes cruzados puros (sin base de datos), con datos sintéticos deterministas.
 * E.1 reparto: las partes siempre suman el gasto exacto, en cualquier modo.
 * E.2 simplificación: la propuesta conserva el saldo neto de cada persona.
 * E.3 pago parcial: lo informado más lo pendiente es la deuda original.
 * E.4 importación: la clasificación de duplicados es determinista y una fila ya importada nunca es «nueva».
 * E.5 reparto del servidor (split.ts) con partes exactas coincide con esas partes; sin ellas, igual que antes.
 * E.6 significado explícito: un tipo explícito incompatible nunca se acepta; el permitido gana a la categoría.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { partialPayment, preservesNets, simplifyDebts, splitShares } from './together.js';
import { classifyRows, importKeyOf, type ImportCandidate } from './imports.js';
import { splitTrip } from './split.js';
import { classify, flowKindAllowed } from './flows.js';

let seed = 42;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const ORDER = ['a', 'b', 'c', 'd'];

test('E.1 las partes suman el gasto exacto (iguales, importes, porcentajes)', () => {
  for (let i = 0; i < 300; i += 1) {
    const amount = 1 + Math.floor(rand() * 100000);
    const equal = splitShares(amount, { mode: 'equal', among: ORDER.filter(() => rand() > 0.3) }, ORDER);
    assert.ok(equal.ok && [...equal.shares.values()].reduce((s, v) => s + v, 0) === amount);
    const p1 = Math.floor(rand() * 60);
    const p2 = Math.floor(rand() * (100 - p1));
    const percent = splitShares(amount, { mode: 'percent', values: { a: p1, b: p2, c: 100 - p1 - p2 } }, ORDER);
    assert.ok(percent.ok && [...percent.shares.values()].reduce((s, v) => s + v, 0) === amount);
    const cut = Math.floor(rand() * amount);
    const amounts = splitShares(amount, { mode: 'amounts', values: { a: cut / 100, d: (amount - cut) / 100 } }, ORDER);
    assert.ok(amounts.ok && [...amounts.shares.values()].reduce((s, v) => s + v, 0) === amount);
  }
});

test('E.2 la simplificación conserva los saldos', () => {
  for (let i = 0; i < 200; i += 1) {
    const nets = ORDER.slice(0, 3).map((id) => ({ id, net: Math.floor(rand() * 20000) - 10000 }));
    nets.push({ id: 'd', net: -nets.reduce((s, n) => s + n.net, 0) });
    assert.equal(preservesNets(nets, simplifyDebts(nets)), true);
    assert.ok(simplifyDebts(nets).length <= nets.length - 1);
  }
});

test('E.3 pago parcial: informado + pendiente = deuda', () => {
  for (let i = 0; i < 100; i += 1) {
    const total = 1 + Math.floor(rand() * 50000);
    const paid = 1 + Math.floor(rand() * total);
    const result = partialPayment(total, paid);
    assert.ok(result.ok && result.reported + result.remaining === total);
  }
});

test('E.4 duplicados deterministas; una fila ya importada nunca es nueva', () => {
  const rows: ImportCandidate[] = Array.from({ length: 30 }, (_, i) => ({ row: i + 1, date: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`, amount: 5 + (i % 7), type: i % 3 ? 'expense' : 'income', description: `Fila ${i % 10}`, currency: 'EUR', externalId: i % 4 ? null : `X${i}` }));
  const existing = rows.filter((row) => row.row % 5 === 0).map((row) => ({ id: `m${row.row}`, type: row.type, date: row.date, amount: row.amount, currency: 'EUR', description: 'otra', fingerprint: 'f', importKey: importKeyOf('acc', 'h', row.row, row.externalId) }));
  const once = classifyRows('acc', 'h', rows, existing);
  assert.deepEqual(once, classifyRows('acc', 'h', rows, existing));
  for (const verdict of once.filter((v) => v.row % 5 === 0)) assert.ok(verdict.blocked);
});

test('E.5 el reparto del grupo honra partes exactas y deja igual lo antiguo', () => {
  const members = ORDER.slice(0, 3).map((id) => ({ id, name: id, color: '#000', contributed: 0 }));
  const legacy = splitTrip(members, [{ paidBy: 'a', amount: 10 }]);
  assert.deepEqual([...legacy.people.map((p) => p.share)].sort(), [3.33, 3.33, 3.34]);
  assert.equal(Math.round(legacy.people.reduce((s, p) => s + p.share, 0) * 100), 1000);
  const exact = splitTrip(members, [{ paidBy: 'a', amount: 10, shares: [{ id: 'b', amount: 7 }, { id: 'c', amount: 3 }] }]);
  assert.deepEqual(exact.people.map((p) => p.share), [0, 7, 3]);
  const broken = splitTrip(members, [{ paidBy: 'a', amount: 10, shares: [{ id: 'b', amount: 7 }] }]);
  assert.deepEqual(broken.people.map((p) => p.share), legacy.people.map((p) => p.share));
});

test('E.6 significado explícito: compatible gana a la categoría; incompatible no se acepta', () => {
  assert.equal(flowKindAllowed('expense', 'investment_buy'), false);
  assert.equal(flowKindAllowed('expense', 'debt_principal'), true);
  assert.equal(classify({ type: 'expense', category: 'Ocio', flowKind: 'debt_principal', investAccount: false }).kind, 'debt_principal');
  assert.equal(classify({ type: 'income', category: 'Devolución', flowKind: 'income', investAccount: false }).kind, 'income');
});
