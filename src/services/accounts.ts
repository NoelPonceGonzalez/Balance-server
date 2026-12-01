import type mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { HttpError } from '../http.js';
import { correctBalanceInSession, recordSnapshot } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';

type Session = mongoose.ClientSession;

/** Solo para pruebas: punto dentro de la transacción, entre los cambios de la cuenta y el saldo / las piezas. */
export interface AccountHooks {
  midway?: (session: Session) => Promise<void>;
}

export interface AccountDraft {
  name: string;
  platform: string;
  kind: string;
  tracking: string;
  currency: string;
  balance: number;
  eurPerUnit: number | null;
  notes: string;
  publicAddress: string;
}

/**
 * Alta de una cuenta con su saldo de partida. El saldo de partida es dinero que ya existía (registro, no ingreso):
 * no es un movimiento. Con clave (B027), un reintento devuelve la misma cuenta en vez de crear otra con el mismo saldo.
 */
export async function createAccountOnce(userId: string, draft: AccountDraft, idem: IdempotencyRequest | null): Promise<Outcome<{ account: Record<string, unknown> }>> {
  const outcome = await idempotentTransaction(userId, idem, 201, async (session) => {
    const [account] = await Account.create([{ userId, ...draft }], { session });
    return { account: account.toObject() as Record<string, unknown> };
  });
  await recordSnapshot(userId);
  return outcome;
}

export interface SplitDraft {
  name: string;
  platform: string;
  kind: string;
  tracking: string;
  liquid: number;
  lines: { name: string; assetClass: string; amount: number }[];
}

/** Cuenta con líquido y piezas en una sola transacción: antes, si fallaba una pieza, quedaba la cuenta a medias. */
export async function createSplitOnce(userId: string, draft: SplitDraft, idem: IdempotencyRequest | null, hooks: AccountHooks = {}): Promise<Outcome<{ id: string }>> {
  const outcome = await idempotentTransaction(userId, idem, 201, async (session) => {
    const [account] = await Account.create(
      [{ userId, name: draft.name, platform: draft.platform, kind: draft.kind, tracking: draft.tracking, currency: 'EUR', balance: draft.liquid, notes: '', publicAddress: '' }],
      { session },
    );
    const now = new Date();
    let first = true;
    for (const line of draft.lines) {
      await Holding.create(
        [
          {
            userId,
            accountId: account._id,
            name: line.name,
            symbol: '',
            assetClass: line.assetClass,
            currency: 'EUR',
            quantity: 1,
            unitMarketValue: line.amount,
            valuedAt: now,
            priceSource: 'manual',
            followMarket: line.assetClass === 'crypto' || line.assetClass === 'etf' || line.assetClass === 'stock',
            amountIsTotal: line.assetClass === 'crypto' || line.assetClass === 'etf' || line.assetClass === 'stock',
            costBasis: null,
          },
        ],
        { session },
      );
      if (first && hooks.midway) await hooks.midway(session);
      first = false;
    }
    return { id: String(account._id) };
  });
  await recordSnapshot(userId);
  return outcome;
}

/** Cambios de una cuenta ya validados. `balance` es el saldo que debe quedar (corrección manual). */
export interface AccountChanges {
  fields: Record<string, unknown>;
  balance?: number;
}

/**
 * Edición de una cuenta (RF3). Los datos de la cuenta y la corrección del saldo van en la misma transacción:
 * el saldo pasa por el libro como ajuste (`correctBalanceInSession`), con el saldo final pedido.
 */
export async function editAccountOnce(
  userId: string,
  id: string,
  changes: AccountChanges,
  idem: IdempotencyRequest | null,
  hooks: AccountHooks = {},
): Promise<Outcome<{ account: Record<string, unknown> }>> {
  const outcome = await idempotentTransaction(userId, idem, 200, async (session) => {
    const account = await Account.findOne({ _id: id, userId }).session(session);
    if (!account) throw new HttpError(404, 'Esa cuenta no existe.');
    account.set(changes.fields);
    await account.save({ session });
    if (hooks.midway) await hooks.midway(session);
    if (changes.balance != null) await correctBalanceInSession(session, userId, id, changes.balance);
    const fresh = await Account.findOne({ _id: id, userId }).session(session).lean();
    return { account: fresh as unknown as Record<string, unknown> };
  });
  await recordSnapshot(userId);
  return outcome;
}
