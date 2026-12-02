import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchProblems, classifyRows, fingerprintOf, importKeyOf, undoProblems, type ExistingMove, type ImportCandidate } from './imports.js';

const ACC = 'acc1';
const row = (n: number, extra: Partial<ImportCandidate> = {}): ImportCandidate => ({ row: n, date: '2026-11-10', amount: 10, type: 'expense', description: `Compra ${n}`, currency: 'EUR', ...extra });
const existing = (id: string, candidate: ImportCandidate, extra: Partial<ExistingMove> = {}): ExistingMove => ({
  id, type: candidate.type, date: candidate.date, amount: candidate.amount, currency: candidate.currency, description: candidate.description, fingerprint: fingerprintOf(ACC, candidate), ...extra,
});

test('identidad de fila: id del banco (sin mayúsculas ni espacios) o archivo + fila', () => {
  assert.equal(importKeyOf(ACC, 'h', 3, ' TX-9 '), 'ext:acc1:tx-9');
  assert.equal(importKeyOf(ACC, 'h', 3, null), 'file:acc1:h:3');
});

test('clases de duplicado por orden de gravedad', () => {
  const rows = [
    row(1, { externalId: 'A' }),
    row(2),
    row(3, { description: 'Exacto' }),
    row(4, { date: '2026-11-15', description: 'Semana' }),
    row(5, { amount: 77, date: '2026-11-20', description: 'Otro texto' }),
    row(6, { amount: 5, date: '2026-11-25', description: 'Café' }),
    row(7, { amount: 5, date: '2026-11-25', description: 'Café' }),
    row(8, { amount: 99, date: '2026-10-01' }),
  ];
  const verdicts = classifyRows(ACC, 'hash', rows, [
    existing('m1', row(1), { importKey: 'ext:acc1:a', description: 'otro' }),
    existing('m2', row(2), { importKey: 'file:acc1:hash:2', description: 'cambiado' }),
    existing('m3', row(3, { description: 'Exacto' })),
    existing('m4', row(4, { amount: 60, date: '2026-11-14', description: 'Compra semanal' }), { period: { from: '2026-11-10', to: '2026-11-16' } }),
    existing('m5', row(5, { amount: 77, date: '2026-11-22', description: 'Distinto' })),
  ]);
  assert.deepEqual(verdicts.map((v) => [v.row, v.kind, v.matches.join(','), v.blocked, v.needsConfirm]), [
    [1, 'external_id', 'm1', true, false],
    [2, 'same_file', 'm2', true, false],
    [3, 'exact', 'm3', false, true],
    [4, 'grouped_overlap', 'm4', false, true],
    [5, 'possible', 'm5', false, false],
    [6, 'repeated', '', false, false],
    [7, 'repeated', '', false, false],
    [8, 'new', '', false, false],
  ]);
  assert.deepEqual(verdicts[5].sameBatch, [7]);
});

test('problemas del lote: vacío, demasiado grande, filas o ids del banco repetidos', () => {
  assert.deepEqual(batchProblems([], ACC, 'h'), ['No hay filas que importar.']);
  assert.ok(batchProblems(Array.from({ length: 501 }, (_, i) => row(i + 1)), ACC, 'h').some((p) => /500/.test(p)));
  assert.deepEqual(batchProblems([row(1), row(1)], ACC, 'h').length, 2);
  assert.deepEqual(batchProblems([row(1, { externalId: 'x' }), row(2, { externalId: 'X' })], ACC, 'h'), ['Las filas 1 y 2 tienen el mismo identificador del banco.']);
});

test('deshacer: solo lotes aplicados, sin ediciones, tiques, órdenes ni referencias', () => {
  const ok = { id: 'm', fingerprint: 'f', current: { fingerprint: 'f', accountId: ACC }, referencedBy: [] };
  assert.deepEqual(undoProblems('applied', [ok]), []);
  assert.deepEqual(undoProblems('undone', [ok]), ['Este lote ya se deshizo.']);
  assert.deepEqual(undoProblems('failed', []), ['Este lote no llegó a guardarse: no hay nada que deshacer.']);
  const problems = undoProblems('applied', [
    { ...ok, current: null },
    { ...ok, current: { fingerprint: 'g', accountId: ACC } },
    { ...ok, current: { fingerprint: 'f', accountId: ACC, receiptId: 'r' } },
    { ...ok, referencedBy: ['el objetivo «Viaje»'] },
    { ...ok, current: { fingerprint: 'g', accountId: ACC } },
  ]);
  assert.equal(problems.length, 4);
  assert.ok(problems.includes('Uno de sus movimientos lo usa el objetivo «Viaje».'));
});
