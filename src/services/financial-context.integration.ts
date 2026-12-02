/**
 * Bloque D — El contexto financiero reúne Wealth, Investments y Personal Finance con la misma fecha y sin mezclar
 * usuarios. MongoDB en memoria (patrimonio_test); nunca producción.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startTestDatabase, stopTestDatabase, clearTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { WealthItem } = await import('../models/WealthItem.js');
const ledger = await import('./ledger.js');
const { financialContext } = await import('./financial-context.js');
const { todayKey } = await import('../domain/finance.js');

describe('Bloque D: contexto financiero', () => {
  before(async () => { await clearTestDatabase(); });
  after(async () => { await stopTestDatabase(); });

  it('mismas definiciones y fecha en las tres partes, cobertura unida y aislamiento', async () => {
    const me = await User.create({ email: 'ctx1@balance.test', passwordHash: 'x', name: 'Yo' });
    const other = await User.create({ email: 'ctx2@balance.test', passwordHash: 'x', name: 'Otro' });
    const userId = String(me._id);
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
    const today = todayKey('Europe/Madrid');
    await ledger.createMovement(userId, { type: 'expense', date: today, amount: 100, currency: 'EUR', category: 'Ocio', description: 'Cine', accountId: bank, applyToBalances: true, confirmDuplicate: true });
    await WealthItem.create({ userId, side: 'liability', kind: 'card', name: 'Tarjeta', currency: 'EUR', valuations: [{ value: 200, date: '2026-01-01' }] });
    await WealthItem.create({ userId, side: 'asset', kind: 'collectible', name: 'Sin valorar', currency: 'EUR' });
    await Account.create({ userId: other._id, name: 'Ajena', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 99_999 });
    const context = await financialContext(userId);
    assert.equal(context.wealth.meta.asOf, context.meta.asOf);
    assert.equal(context.month.meta.asOf, context.meta.asOf);
    assert.equal(context.wealth.view.assets.eur, 900);
    assert.equal(context.wealth.view.liabilities.eur, 200);
    assert.equal(context.wealth.view.net.eur, 700);
    assert.equal(context.month.summary.spending >= 100, true);
    assert.equal(context.investments.positions.length, 0);
    assert.equal(context.coverage.complete, false);
    assert.ok(context.coverage.missing.includes('Sin valorar: sin valoración'));
  });
});
