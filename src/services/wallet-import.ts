import type mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { HttpError } from '../http.js';
import { roundMoney, todayKey } from '../domain/finance.js';
import { User } from '../models/User.js';
import { correctBalanceInSession, insertMovement, recordSnapshot } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import { asClass, asCurrency, asId, asKind, asMoney, asOptionalMoney, asRate, asText, asTracking } from '../validate.js';
import { QUANTITY_TOLERANCE } from '../domain/precision.js';

type Session = mongoose.ClientSession;

/**
 * RF2 (3.E): importar una captura de cartera YA REVISADA por el usuario en una sola operación.
 * La captura dice lo que hay (cantidades y efectivo observados); cada línea dice qué explica la diferencia:
 *  - `existing`: patrimonio que ya existía (registro o corrección; sin efectivo ni aportación);
 *  - `buy`: compra con efectivo de la cuenta (`cash`), con dinero nuevo (`new`) o con dinero de otra cuenta propia
 *    (`{ fromAccountId }`: traspaso interno + compra, no es aportación ni se cuenta dos veces);
 *  - `transfer`: la moneda viene de otra pieza propia (`fromHoldingId`), con su coste.
 * Como se envían cantidades observadas, repetir la misma captura no cambia nada; una captura posterior con otras
 * cantidades aplica solo la diferencia. Las piezas ausentes no se tocan salvo que se confirme quitarlas.
 * Todo en una transacción: si falla una línea, no queda nada. Con clave, un reintento devuelve el mismo resultado.
 */

export type Funding = 'cash' | 'new' | { fromAccountId: string };
export interface ImportLine {
  holdingId: string | null;
  create: { name: string; symbol: string; assetClass: string; currency: string; quoteSource: string | null; quoteId: string | null } | null;
  quantity: number;
  unitMarketValue: number | null;
  change: 'existing' | 'buy' | 'transfer';
  spentEur: number | null;
  funding: Funding | null;
  fromHoldingId: string | null;
}
export interface ImportPlan {
  accountId: string | null;
  createAccount: { name: string; platform: string; kind: string; tracking: string; currency: string; eurPerUnit: number | null } | null;
  cash: number | null;
  lines: ImportLine[];
  removeMissing: string[];
}

export type ImportResult = { accountId: string; created: string[]; changed: string[]; removed: string[]; movements: string[]; unchanged: number };

function readFunding(raw: unknown): Funding | null {
  if (raw == null || raw === '') return null;
  if (raw === 'cash' || raw === 'new') return raw;
  if (typeof raw === 'object' && raw && 'fromAccountId' in raw) return { fromAccountId: asId((raw as { fromAccountId: unknown }).fromAccountId, 'La cuenta de origen') as string };
  throw new HttpError(400, 'El origen del dinero no es válido.');
}

/** Valida y normaliza lo que manda el cliente (los datos que el usuario ha revisado). */
export function readImportPlan(body: Record<string, unknown>): ImportPlan {
  const rawAccount = (body.account || {}) as Record<string, unknown>;
  const accountId = rawAccount.id ? (asId(rawAccount.id, 'La cuenta') as string) : null;
  let createAccount: ImportPlan['createAccount'] = null;
  if (!accountId) {
    const fresh = (rawAccount.new || null) as Record<string, unknown> | null;
    if (!fresh) throw new HttpError(400, 'Falta la cuenta: una existente o los datos de la nueva.');
    const currency = asCurrency(fresh.currency || 'EUR');
    createAccount = {
      name: asText(fresh.name, 'El nombre', 80),
      platform: asText(fresh.platform || fresh.name, 'La plataforma', 80),
      kind: asKind(fresh.kind || 'exchange'),
      tracking: asTracking(fresh.tracking || 'positions'),
      currency,
      eurPerUnit: asRate(fresh.eurPerUnit, currency),
    };
  }
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  if (rawLines.length > 200) throw new HttpError(400, 'Demasiadas líneas en una captura.');
  const lines: ImportLine[] = rawLines.map((item: unknown, index: number) => {
    const row = (item || {}) as Record<string, unknown>;
    const where = `Línea ${index + 1}`;
    const holdingId = row.holdingId ? (asId(row.holdingId, `${where}: la pieza`) as string) : null;
    const rawCreate = (row.new || null) as Record<string, unknown> | null;
    if (!holdingId && !rawCreate) throw new HttpError(400, `${where}: falta la pieza (existente o nueva).`);
    const change = row.change === 'buy' || row.change === 'transfer' ? row.change : row.change == null || row.change === 'existing' ? 'existing' : null;
    if (!change) throw new HttpError(400, `${where}: el cambio tiene que ser existing, buy o transfer.`);
    const line: ImportLine = {
      holdingId,
      create: rawCreate
        ? {
            name: asText(rawCreate.name, `${where}: el nombre`, 80),
            symbol: asText(rawCreate.symbol, `${where}: el símbolo`, 20, false).toUpperCase(),
            assetClass: asClass(rawCreate.assetClass || 'crypto'),
            currency: asCurrency(rawCreate.currency || 'EUR'),
            quoteSource: rawCreate.quoteSource === 'coingecko' || rawCreate.quoteSource === 'yahoo' ? String(rawCreate.quoteSource) : null,
            quoteId: typeof rawCreate.quoteId === 'string' && rawCreate.quoteId ? rawCreate.quoteId.slice(0, 120) : null,
          }
        : null,
      quantity: asMoney(row.quantity, `${where}: la cantidad`, true),
      unitMarketValue: asOptionalMoney(row.unitMarketValue, `${where}: el precio`),
      change,
      spentEur: asOptionalMoney(row.spentEur, `${where}: lo pagado`),
      funding: readFunding(row.funding),
      fromHoldingId: row.fromHoldingId ? (asId(row.fromHoldingId, `${where}: la pieza de origen`) as string) : null,
    };
    if (change === 'buy' && (!line.funding || !(line.spentEur && line.spentEur > 0))) throw new HttpError(400, `${where}: una compra necesita lo pagado y de dónde sale el dinero.`);
    if (change === 'transfer' && !line.fromHoldingId) throw new HttpError(400, `${where}: un traspaso necesita la pieza de origen.`);
    return line;
  });
  const removeMissing = Array.isArray(body.removeMissing) ? body.removeMissing.map((id: unknown) => asId(id, 'La pieza a quitar') as string) : [];
  if (removeMissing.length && body.confirmRemoval !== true) throw new HttpError(400, 'Para quitar piezas que no salen en la captura hay que confirmarlo (confirmRemoval).');
  const cash = body.cash == null || body.cash === '' ? null : asMoney(body.cash, 'El efectivo', true);
  return { accountId, createAccount, cash, lines, removeMissing };
}

const EPS = QUANTITY_TOLERANCE;

export async function importWallet(userId: string, plan: ImportPlan, idem: IdempotencyRequest | null, hooks: { afterLine?: (index: number, session: Session) => Promise<void> } = {}): Promise<Outcome<ImportResult>> {
  const user = await User.findById(userId).select('timezone');
  const today = todayKey(user?.timezone || 'Europe/Madrid');
  const outcome = await idempotentTransaction(userId, idem, 201, async (session): Promise<ImportResult> => {
    const result: ImportResult = { accountId: '', created: [], changed: [], removed: [], movements: [], unchanged: 0 };
    let accountId = plan.accountId;
    if (accountId) {
      const owned = await Account.findOne({ _id: accountId, userId, archived: { $ne: true } }).session(session);
      if (!owned) throw new HttpError(404, 'Esa cuenta no existe.');
    } else {
      // Cuenta nueva: su efectivo es patrimonio que ya existía (saldo de partida), no dinero nuevo.
      const [fresh] = await Account.create([{ userId, ...plan.createAccount, balance: plan.cash ?? 0, notes: '', publicAddress: '' }], { session });
      accountId = String(fresh._id);
    }
    result.accountId = accountId;
    const base = { date: today, currency: 'EUR', category: '', applyToBalances: true, confirmDuplicate: true };
    const record = (saved: { id: string }) => result.movements.push(saved.id);

    for (const [index, line] of plan.lines.entries()) {
      let holding = line.holdingId ? await Holding.findOne({ _id: line.holdingId, userId, accountId }).session(session) : null;
      if (line.holdingId && !holding) throw new HttpError(404, `Línea ${index + 1}: esa pieza no está en la cuenta.`);
      if (!holding && line.create) {
        [holding] = await Holding.create(
          [{ userId, accountId, ...line.create, quantity: 0, costBasis: null, unitMarketValue: line.unitMarketValue, valuedAt: line.unitMarketValue == null ? null : new Date(), followMarket: false, priceSource: 'manual', notes: '' }],
          { session },
        );
        result.created.push(String(holding._id));
      }
      if (!holding) throw new HttpError(400, `Línea ${index + 1}: falta la pieza.`);
      const holdingId = String(holding._id);
      if (line.unitMarketValue != null && holding.priceSource !== 'market') {
        await Holding.updateOne({ _id: holdingId, userId }, { $set: { unitMarketValue: line.unitMarketValue, valuedAt: new Date() } }).session(session);
      }
      const delta = roundMoney(line.quantity - holding.quantity, 8);
      if (Math.abs(delta) < EPS) {
        result.unchanged += 1;
      } else if (line.change === 'existing' || delta < 0) {
        // Patrimonio que ya existía (o una cantidad menor sin explicación): corrección con traza, sin efectivo.
        await Holding.updateOne(
          { _id: holdingId, userId },
          {
            $set: { quantity: line.quantity, ...(line.spentEur != null && delta > 0 ? { costBasis: roundMoney((holding.costBasis ?? 0) + line.spentEur) } : {}) },
            $push: { corrections: { at: new Date(), quantityFrom: holding.quantity, quantityTo: line.quantity, costFrom: holding.costBasis ?? null, costTo: line.spentEur != null && delta > 0 ? roundMoney((holding.costBasis ?? 0) + line.spentEur) : holding.costBasis ?? null } },
          },
        ).session(session);
        result.changed.push(holdingId);
      } else if (line.change === 'transfer') {
        const from = await Holding.findOne({ _id: line.fromHoldingId, userId }).session(session);
        if (!from) throw new HttpError(404, `Línea ${index + 1}: la pieza de origen no está.`);
        const value = roundMoney(Math.max(0.01, line.spentEur ?? delta * (line.unitMarketValue ?? holding.unitMarketValue ?? 0)));
        record(await insertMovement(session, userId, { ...base, type: 'transfer', amount: value, description: holding.name, accountId: String(from.accountId), counterAccountId: accountId, holdingId: String(from._id), counterHoldingId: holdingId, quantity: delta }));
        result.changed.push(holdingId);
      } else {
        const spent = line.spentEur as number;
        const funding = line.funding as Funding;
        if (typeof funding === 'object') {
          if (funding.fromAccountId === accountId) throw new HttpError(400, `Línea ${index + 1}: el dinero no puede venir de la misma cuenta; usa «cash».`);
          // Traspaso interno + compra: el dinero se mueve, no aparece ni se cuenta dos veces.
          record(await insertMovement(session, userId, { ...base, type: 'transfer', amount: spent, description: `Para ${holding.name}`.slice(0, 500), accountId: funding.fromAccountId, counterAccountId: accountId }));
        } else if (funding === 'new') {
          record(await insertMovement(session, userId, { ...base, type: 'deposit', amount: spent, description: `Aportación para ${holding.name}`.slice(0, 500), accountId }));
        }
        record(await insertMovement(session, userId, { ...base, type: 'buy', amount: spent, description: `Compra de ${holding.name}`.slice(0, 500), accountId, holdingId, quantity: delta }));
        result.changed.push(holdingId);
      }
      if (hooks.afterLine) await hooks.afterLine(index, session);
    }

    for (const id of plan.removeMissing) {
      const gone = await Holding.findOne({ _id: id, userId, accountId }).session(session);
      if (!gone) throw new HttpError(404, 'Una pieza a quitar no está en la cuenta.');
      if (gone.quantity > EPS) {
        await Holding.updateOne(
          { _id: id, userId },
          { $set: { quantity: 0 }, $push: { corrections: { at: new Date(), quantityFrom: gone.quantity, quantityTo: 0, costFrom: gone.costBasis ?? null, costTo: gone.costBasis ?? null } } },
        ).session(session);
        result.removed.push(id);
      }
    }

    // Efectivo observado al final (después de compras y traspasos). En una cuenta existente, la diferencia que
    // queda es una corrección del libro (3.D); en una nueva ya es el saldo de partida.
    if (plan.cash != null && plan.accountId) await correctBalanceInSession(session, userId, accountId, plan.cash);
    return result;
  });
  await recordSnapshot(userId);
  return outcome;
}
