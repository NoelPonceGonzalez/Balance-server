/** MACROFASE 08 (M) — B054: planes compartidos cuando alguien borra su cuenta. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { departurePlan, type DepartureInput } from './shared-departure.ts';

const base = (extra: Partial<DepartureInput> = {}): DepartureInput => ({
  ownerId: 'ana', kind: 'gastos',
  members: [{ userId: 'ana', name: 'Ana' }, { userId: 'luis', name: 'Luis' }],
  expenses: [
    { id: 'e1', paidBy: 'ana', hasReceipt: true, charge: 'pending', hasChargeAccount: true },
    { id: 'e2', paidBy: 'luis', hasReceipt: false, charge: 'none', hasChargeAccount: false },
  ],
  activity: [{ title: 'Ana añadió Cena' }, { title: 'Luis añadió Taxi' }, { title: 'Anabel saldó' }],
  ...extra,
});

test('plan personal del usuario: se borra', () => {
  assert.equal(departurePlan(base({ kind: 'patrimonio', members: [] }), 'ana').action, 'delete');
});

test('compartido con un único participante (él mismo): se borra', () => {
  assert.equal(departurePlan(base({ members: [{ userId: 'ana', name: 'Ana' }] }), 'ana').action, 'delete');
});

test('el creador se va con otro participante: se conserva, la propiedad pasa al otro y su nombre se anonimiza', () => {
  const d = departurePlan(base(), 'ana');
  assert.equal(d.action, 'keep');
  if (d.action !== 'keep') return;
  assert.equal(d.newOwnerId, 'luis');
  assert.equal(d.memberIndex, 0);
  assert.deepEqual(d.expenseIds, ['e1'], 'solo sus gastos pierden foto y referencias; el importe se queda');
  assert.deepEqual(d.activityIndexes, [0], '«Anabel» no se confunde con «Ana»');
});

test('se va un participante que no es el creador: el creador sigue siendo el mismo', () => {
  const d = departurePlan(base(), 'luis');
  assert.equal(d.action, 'keep');
  if (d.action !== 'keep') return;
  assert.equal(d.newOwnerId, null);
  assert.deepEqual(d.expenseIds, ['e2']);
});

test('grupo grande: el sucesor es el primer participante que queda (determinista)', () => {
  const members = ['ana', 'luis', 'eva', 'pau', 'rita', 'max'].map((u) => ({ userId: u, name: u.toUpperCase() }));
  const d = departurePlan(base({ members }), 'ana');
  assert.equal(d.action === 'keep' && d.newOwnerId, 'luis');
});

test('participantes que ya se fueron no cuentan: ni como sucesor ni para conservar el plan', () => {
  const members = [{ userId: 'ana', name: 'Ana' }, { userId: 'luis', name: 'Cuenta eliminada', departed: true }, { userId: 'eva', name: 'Eva' }];
  const d = departurePlan(base({ members }), 'ana');
  assert.equal(d.action === 'keep' && d.newOwnerId, 'eva');
  const lastAlive = departurePlan(base({ members: [{ userId: 'ana', name: 'Ana' }, { userId: 'luis', name: 'Cuenta eliminada', departed: true }] }), 'ana');
  assert.equal(lastAlive.action, 'delete');
});

test('plan ajeno no compartido en el que no participa: no se toca', () => {
  const d = departurePlan(base({ kind: 'patrimonio', ownerId: 'luis' }), 'ana');
  assert.equal(d.action, 'keep');
  assert.equal(d.action === 'keep' && d.memberIndex, -1);
});

test('plan liquidado o con liquidaciones parciales: la decisión no depende de los saldos (no se tocan importes)', () => {
  const settled = base({ expenses: [{ id: 'e1', paidBy: 'ana', hasReceipt: false, charge: 'done', hasChargeAccount: true }] });
  const d = departurePlan(settled, 'ana');
  assert.equal(d.action, 'keep');
  assert.deepEqual(d.action === 'keep' && d.expenseIds, ['e1']);
});
