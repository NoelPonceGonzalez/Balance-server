/**
 * MACROFASE 03 (E) — Integración entre sistemas con MongoDB real en memoria (patrimonio_test; nunca producción).
 * E.7 importar → Personal Finance lo cuenta; deshacer lo quita (mismo mes, mismos totales que antes).
 * E.8 grupo con partes exactas → la posición propia del contexto financiero coincide con la vista del grupo.
 * E.9 contexto financiero: 16 áreas con su descriptor, documentos sin contenido, fiscal con retención conocida,
 *     dependencia de la pasarela de IA y aislamiento entre usuarios.
 * E.10 borrar la cuenta borra los lotes de importación.
 * Datos sintéticos.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Plan } = await import('../models/Plan.js');
const { Import } = await import('../models/Import.js');
const ledger = await import('./ledger.js');
const { importOnce, undoImportOnce } = await import('./imports.js');
const { financeOverview } = await import('./personal-finance.js');
const { financialContext } = await import('./financial-context.js');
const { deleteUserData } = await import('./delete-user.js');
const { todayKey } = await import('../domain/finance.js');
const { splitTrip } = await import('../domain/split.js');

let seq = 0;
async function person() {
  seq += 1;
  const user = await User.create({ email: `m3-${seq}@balance.test`, passwordHash: 'x', name: `P${seq}` });
  const userId = String(user._id);
  const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
  return { userId, bank };
}
const today = todayKey('Europe/Madrid');
const HASH = 'f'.repeat(64);

describe('MACROFASE 03: integración entre sistemas', () => {
  before(async () => { await clearTestDatabase(); });
  after(async () => { await stopTestDatabase(); });

  it('E.7 lo importado cuenta en el mes y deshacerlo lo devuelve todo a como estaba', async () => {
    const { userId, bank } = await person();
    const before = await financeOverview(userId, today.slice(0, 7));
    const done = await importOnce(userId, {
      accountId: bank, fileName: 'x.csv', fileKind: 'csv', fileHash: HASH, part: 1, parts: 1, confirmed: [],
      rows: [
        { row: 1, date: today, amount: 40, type: 'expense', description: 'Súper', currency: 'EUR', category: 'Supermercado' },
        { row: 2, date: today, amount: 900, type: 'income', description: 'Nómina', currency: 'EUR', category: 'Nómina' },
      ],
    }, null);
    const during = await financeOverview(userId, today.slice(0, 7));
    assert.equal(during.summary.spending - before.summary.spending, 40);
    assert.equal(during.summary.income - before.summary.income, 900);
    await undoImportOnce(userId, done.body.id, null);
    const after2 = await financeOverview(userId, today.slice(0, 7));
    assert.equal(after2.summary.spending, before.summary.spending);
    assert.equal(after2.summary.income, before.summary.income);
    assert.equal((await Account.findById(bank).lean())!.balance, 1_000);
  });

  it('E.8 y E.9 contexto: posición propia del grupo, 16 áreas, documentos y fiscal', async () => {
    const me = await person();
    const friend = await person();
    const outsider = await person();
    const plan = await Plan.create({
      userId: me.userId, name: 'Piso', kind: 'gastos', joinCode: randomBytes(9).toString('base64url'),
      members: [{ userId: me.userId, name: 'Yo', color: '#111111' }, { userId: friend.userId, name: 'Amiga', color: '#222222' }],
      tripExpenses: [
        { name: 'Alquiler', amount: 1000, paidBy: me.userId, date: today, splitMode: 'percent', shares: [{ userId: me.userId, amount: 600, percent: 60 }, { userId: friend.userId, amount: 400, percent: 40 }] },
        { name: 'Luz', amount: 50, paidBy: friend.userId, date: today },
      ],
      openingBalance: 0, startDate: today, targetAmount: 0, targetDate: today, monthlySavings: 0, linkedAccountIds: [],
    });
    const live = splitTrip(plan.members.map((m) => ({ id: String(m.userId), name: m.name, color: m.color, contributed: 0 })), plan.tripExpenses.map((e) => ({ paidBy: String(e.paidBy), amount: e.amount, splitAmong: [], shares: (e.shares || []).map((s) => ({ id: String(s.userId), amount: s.amount })) })));
    await ledger.createMovement(me.userId, { type: 'income', date: today, amount: 8.5, currency: 'EUR', category: 'Bolsa', description: 'Dividendo', accountId: me.bank, applyToBalances: true, flowKind: 'dividend', withholding: 1.5 });
    await importOnce(me.userId, { accountId: me.bank, fileName: 'y.csv', fileKind: 'csv', fileHash: 'e'.repeat(64), part: 1, parts: 1, confirmed: [], rows: [{ row: 1, date: today, amount: 3, type: 'expense', description: 'Café', currency: 'EUR' }] }, null);
    const context = await financialContext(me.userId);
    assert.equal(context.index.length, 16);
    for (const item of context.index) {
      assert.equal(item.currency, 'EUR');
      assert.equal(item.asOf, context.meta.asOf);
      assert.ok(['complete', 'partial', 'estimated', 'unknown'].includes(item.quality));
      assert.ok(['confirmed', 'forecast', 'mixed'].includes(item.basis));
    }
    assert.equal(context.shared.groups, 1);
    assert.equal(context.shared.net, live.people.find((p) => p.id === me.userId)!.net);
    assert.equal(context.index.find((item) => item.area === 'shared')!.scope, 'user-share');
    assert.deepEqual([context.documents.applied, context.documents.rows], [1, 1]);
    assert.ok(!JSON.stringify(context.documents).includes('Café'));
    assert.deepEqual([context.tax.dividends, context.tax.withheld], [8.5, 1.5]);
    assert.ok(context.index.find((item) => item.area === 'tax')!.unknowns.some((text) => /dispositivo/.test(text)));
    assert.match(context.dependency, /AI Gateway Foundation/);
    const theirs = await financialContext(outsider.userId);
    assert.equal(theirs.shared.groups, 0);
    assert.equal(theirs.documents.applied, 0);
  });

  it('E.10 borrar la cuenta borra sus lotes de importación', async () => {
    const { userId, bank } = await person();
    await importOnce(userId, { accountId: bank, fileName: 'z.csv', fileKind: 'csv', fileHash: 'd'.repeat(64), part: 1, parts: 1, confirmed: [], rows: [{ row: 1, date: today, amount: 1, type: 'expense', description: 'x', currency: 'EUR' }] }, null);
    assert.equal(await Import.countDocuments({ userId }), 1);
    await deleteUserData(userId);
    assert.equal(await Import.countDocuments({ userId }), 0);
  });
});
