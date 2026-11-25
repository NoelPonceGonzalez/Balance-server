import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

// La base de pruebas se levanta antes de importar nada que cargue la configuración.
await startTestDatabase();
const { User } = await import('../models/User.js');
const { Account } = await import('../models/Account.js');
const { Movement } = await import('../models/Movement.js');
const ledger = await import('./ledger.js');

async function seedUser(email: string) {
  const user = await User.create({ email, passwordHash: 'no-es-una-contraseña', name: 'Prueba' });
  return String(user._id);
}

async function bank(userId: string, balance: number) {
  const account = await Account.create({ userId, name: 'Banco de prueba', platform: 'Prueba', kind: 'bank', tracking: 'balance', currency: 'EUR', balance });
  return String(account._id);
}

const balanceOf = async (id: string) => (await Account.findById(id).lean())!.balance;

describe('libro financiero con MongoDB (transacciones)', () => {
  before(async () => clearTestDatabase());
  beforeEach(async () => clearTestDatabase());
  after(async () => stopTestDatabase());

  it('alta, edición y borrado de un gasto mueven el saldo una sola vez y lo devuelven', async () => {
    const userId = await seedUser('a@balance.test');
    const accountId = await bank(userId, 100);
    const base = { type: 'expense' as const, date: '2026-11-20', currency: 'EUR', description: 'Compra', accountId, applyToBalances: true };

    const created = await ledger.createMovement(userId, { ...base, amount: 30 });
    assert.equal(await balanceOf(accountId), 70);
    assert.equal(await Movement.countDocuments({ userId }), 1);

    await ledger.updateMovement(userId, created.id, { ...base, amount: 50 });
    assert.equal(await balanceOf(accountId), 50);
    assert.equal(await Movement.countDocuments({ userId }), 1);

    await ledger.deleteMovement(userId, created.id);
    assert.equal(await balanceOf(accountId), 100);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });

  it('un duplicado exacto se rechaza sin tocar el saldo, salvo confirmación expresa', async () => {
    const userId = await seedUser('b@balance.test');
    const accountId = await bank(userId, 100);
    const input = { type: 'expense' as const, date: '2026-11-20', amount: 10, currency: 'EUR', description: 'Café', accountId, applyToBalances: true };
    await ledger.createMovement(userId, input);
    await assert.rejects(() => ledger.createMovement(userId, input), (error: { status?: number; code?: string }) => error.status === 409 && error.code === 'duplicate');
    assert.equal(await balanceOf(accountId), 90);
    await ledger.createMovement(userId, { ...input, confirmDuplicate: true });
    assert.equal(await balanceOf(accountId), 80);
  });

  it('un usuario no puede apuntar en la cuenta de otro', async () => {
    const owner = await seedUser('c@balance.test');
    const intruder = await seedUser('d@balance.test');
    const accountId = await bank(owner, 100);
    await assert.rejects(() => ledger.createMovement(intruder, { type: 'expense', date: '2026-11-20', amount: 5, currency: 'EUR', accountId, applyToBalances: true }));
    assert.equal(await balanceOf(accountId), 100);
    assert.equal(await Movement.countDocuments({}), 0);
  });

  it('si la operación falla, la transacción no deja ni saldo ni movimiento a medias', async () => {
    const userId = await seedUser('e@balance.test');
    const accountId = await bank(userId, 100);
    await assert.rejects(() => ledger.createMovement(userId, { type: 'expense', date: '2026-11-20', amount: 5, currency: 'USD', accountId, applyToBalances: true }));
    assert.equal(await balanceOf(accountId), 100);
    assert.equal(await Movement.countDocuments({ userId }), 0);
  });
});
