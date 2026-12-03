/**
 * MACROFASE 05 (M) — Integración con MongoDB en memoria (patrimonio_test; nunca producción): informes conservados
 * (regenerar no toca el anterior), aislamiento entre usuarios, resúmenes periódicos sin duplicar y borrado de cuenta.
 * Se ejecuta en Windows con `npm run test:integration` (en Linux no hay binario de MongoDB en memoria).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startTestDatabase, stopTestDatabase, clearTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const ledgerSvc = await import('../services/ledger.js');
const { todayKey } = await import('../domain/finance.js');
const { ReportSnapshot, AiSuggestion, ClassificationRule, AutomationState } = await import('../models/AiAuto.js');
const { AiAdminLog } = await import('../models/AiAdmin.js');
const { AiSettings } = await import('../models/AiAccess.js');
const { generateReport, storeReport, listReports } = await import('./reports/runtime.js');
const { mongoSummaryStore } = await import('./reports/scheduled.js');
const { summariesSweep } = await import('./reports/sweep.js');
const { deleteUserData } = await import('../services/delete-user.js');

describe('MACROFASE 05: informes, resúmenes y borrado con base de datos', () => {
  before(async () => { await clearTestDatabase(); });
  after(async () => { await stopTestDatabase(); });

  it('conservar, regenerar sin tocar el anterior, aislamiento y resúmenes periódicos sin duplicar', async () => {
    const me = await User.create({ email: 'm05a@balance.test', passwordHash: 'x', name: 'Yo' });
    const other = await User.create({ email: 'm05b@balance.test', passwordHash: 'x', name: 'Otro' });
    const userId = String(me._id);
    const bank = String((await Account.create({ userId, name: 'Banco', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 1_000 }))._id);
    const today = todayKey('Europe/Madrid');
    await ledgerSvc.createMovement(userId, { type: 'expense', date: today, amount: 40, currency: 'EUR', category: 'Restaurantes', description: 'Cena', accountId: bank, applyToBalances: true, confirmDuplicate: true });
    const first = await generateReport(userId, 'monthly', { month: today.slice(0, 7) });
    const stored = await storeReport(userId, first, 'manual');
    const original = await ReportSnapshot.findById(stored.id).lean();
    await ledgerSvc.createMovement(userId, { type: 'expense', date: today, amount: 60, currency: 'EUR', category: 'Restaurantes', description: 'Otra cena', accountId: bank, applyToBalances: true, confirmDuplicate: true });
    const second = await generateReport(userId, 'monthly', { month: today.slice(0, 7) });
    const regenerated = await storeReport(userId, second, 'manual', stored.id);
    const again = await ReportSnapshot.findById(stored.id).lean();
    assert.deepEqual(again?.content, original?.content, 'el informe conservado no cambia');
    const newer = await ReportSnapshot.findById(regenerated.id).lean();
    assert.equal(String(newer?.supersedes), stored.id);
    const spend = (doc: unknown) => ((doc as { content: { sections: { facts: { id: string; value: number }[] }[] } }).content.sections.flatMap((s) => s.facts).find((f) => f.id === 'summary.spending')?.value);
    assert.equal(Number(spend(newer)) - Number(spend(original)), 60);
    assert.equal((await listReports(String(other._id))).length, 0, 'otro usuario no ve nada');
    await assert.rejects(storeReport(String(other._id), second, 'manual', stored.id), /no existe/);
    await AiSettings.create({ userId: me._id, summaries: { frequency: 'monthly', enrich: false, notify: true } });
    const sweep1 = await summariesSweep(mongoSummaryStore);
    const sweep2 = await summariesSweep(mongoSummaryStore);
    assert.equal(sweep1.created, 1);
    assert.equal(sweep2.created, 0);
    assert.equal(await ReportSnapshot.countDocuments({ userId: me._id, origin: 'scheduled' }), 1);
  });

  it('borrar la cuenta borra informes, sugerencias, reglas y estado; el registro de administración queda anónimo', async () => {
    const me = await User.create({ email: 'm05c@balance.test', passwordHash: 'x', name: 'Borrar' });
    const userId = String(me._id);
    await ReportSnapshot.create({ userId: me._id, kind: 'monthly', from: '2026-11-01', to: '2026-11-30', version: 'x', content: { a: 1 } });
    await AiSuggestion.create({ userId: me._id, key: 'k', kind: 'anomaly', title: 't', body: 'b', expiresAt: new Date(Date.now() + 86_400_000) });
    await ClassificationRule.create({ userId: me._id, merchantKey: 'bar', direction: 'out', category: 'Ocio' });
    await AutomationState.create({ userId: me._id });
    await AiAdminLog.create({ actor: 'propietario', action: 'entitlement', target: userId, after: { plan: 'intelligence' } });
    await deleteUserData(userId);
    for (const model of [ReportSnapshot, AiSuggestion, ClassificationRule, AutomationState]) assert.equal(await (model as typeof ReportSnapshot).countDocuments({ userId: me._id }), 0);
    assert.equal(await AiAdminLog.countDocuments({ target: userId }), 0);
    assert.equal(await AiAdminLog.countDocuments({ target: '(cuenta eliminada)' }), 1);
  });
});
