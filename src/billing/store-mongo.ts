/**
 * MACROFASE 08 (F.4) — Almacén de facturación en MongoDB con transacción real (réplica, como las escrituras
 * financieras de 3.A). Mismas garantías que MemoryBillingStore: evento + suscripción + factura, todo o nada.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { BillingEventRecord, BillingInvoice, Subscription } from '../models/Commerce.js';
import { EMPTY_SUBSCRIPTION, type SubscriptionState } from '../commerce/subscription.js';
import { isDuplicateKeyError } from '../domain/idempotency.js';
import { DuplicateEvent, type BillingStore, type BillingTx } from './process.js';

const FIELDS = Object.keys(EMPTY_SUBSCRIPTION) as (keyof SubscriptionState)[];

export function toState(doc: Record<string, unknown> | null): SubscriptionState | null {
  if (!doc) return null;
  const out = { ...EMPTY_SUBSCRIPTION } as Record<string, unknown>;
  for (const key of FIELDS) if (doc[key] !== undefined) out[key] = doc[key];
  return out as unknown as SubscriptionState;
}

let indexes: Promise<unknown> | null = null;

export class MongoBillingStore implements BillingStore {
  async transaction<T>(work: (tx: BillingTx) => Promise<T>): Promise<T> {
    if (!indexes) indexes = Promise.all([BillingEventRecord.createIndexes(), BillingInvoice.createIndexes(), Subscription.createIndexes()]).catch(() => (indexes = null));
    await indexes;
    const session = await mongoose.startSession();
    try {
      const box: { value: T | null } = { value: null };
      await session.withTransaction(async () => {
        const tx: BillingTx = {
          hasEvent: async (provider, eventId) => Boolean(await BillingEventRecord.exists({ provider, eventId }).session(session)),
          insertEvent: async (event) => {
            try {
              await BillingEventRecord.create([{ ...event, at: new Date() }], { session });
            } catch (error) {
              if (isDuplicateKeyError(error)) throw new DuplicateEvent();
              throw error;
            }
          },
          userExists: async (userId) => mongoose.isValidObjectId(userId) && Boolean(await User.exists({ _id: userId }).session(session)),
          loadSubscription: async (userId) => toState((await Subscription.findOne({ userId }).session(session).lean()) as Record<string, unknown> | null),
          saveSubscription: async (userId, state) => {
            await Subscription.updateOne({ userId }, { $set: state }, { upsert: true, session });
          },
          addInvoice: async (row) => {
            const number = `${row.test ? 'PRUEBA' : 'BAL'}-${row.at.slice(0, 7).replace('-', '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
            await BillingInvoice.create([{ ...row, number }], { session });
          },
        };
        box.value = await work(tx);
      });
      return box.value as T;
    } finally {
      await session.endSession();
    }
  }
}
