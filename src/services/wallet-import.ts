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
import { isQuoteId, type QuoteSource } from '../domain/market.js';
import { attachQuote } from './market.js';

/** Efectos externos tras confirmar (las pruebas los sustituyen para no salir a la red). */
export const importEffects: { attachQuote: (userId: string, holdingId: string, source: QuoteSource, externalId: string) => Promise<unknown> } = { attachQuote };

type Session = mongoose.ClientSession;

/**
 * RF2 (3.E): importar una captura de cartera YA REVISADA por el usuario en una sola operación.
 * La captura dice lo que hay (cantidades y efectivo observados); cada línea dice qué explica la diferencia:
 *  - `existing`: patrimonio que ya existía (registro o corrección; sin efectivo ni aportación);
 *  - `buy`: compra con efectivo de la cuenta (`cash`), con dinero nuevo (`new`) o con dinero de otra cuenta propia
 *    (`{ fromAccountId }`: traspaso interno + compra, no es aportación ni se cuenta dos veces);
 *  - `transfer`: la moneda viene de otra pieza propia (`fromHoldingId`) o se va a otra pieza propia (`toHoldingId`),
 *    con su coste (no es venta ni compra);
 *  - `sell`: la cantidad baja porque se vendió (`receivedEur` entra en el efectivo de la cuenta).
 * Además (3.E cierre, captura de TicketCam): `funding: 'history'` (lote registrado sin efectivo, como el editor de
 * piezas), `costBasis` (corrección de coste con traza), `update` (nombre y tipo), `expectedQuantity` (la cantidad que
 * vio el usuario: si cambió mientras revisaba, 409 y no se aplica nada), `flows` (movimientos de una lista de
 * actividad), `cashAdjust` (efectivo relativo cuando la foto no lo trae) y `account.tracking`.
 * Como se envían cantidades observadas, repetir la misma captura no cambia nada; una captura posterior con otras
 * cantidades aplica solo la diferencia. Las piezas ausentes no se tocan salvo que se confirme quitarlas.
 * Todo en una transacción: si falla una línea, no queda nada. Con clave, un reintento devuelve el mismo resultado.
 */

export type Funding = 'cash' | 'new' | 'history' | { fromAccountId: string };
export type ImportChange = 'existing' | 'buy' | 'transfer' | 'sell';
export interface ImportLine {
  holdingId: string | null;
  create: { name: string; symbol: string; assetClass: string; currency: string; quoteSource: string | null; quoteId: string | null } | null;
  quantity: number;
  expectedQuantity: number | null;
  unitMarketValue: number | null;
  change: ImportChange;
  spentEur: number | null;
  receivedEur: number | null;
  funding: Funding | null;
  fromHoldingId: string | null;
  toHoldingId: string | null;
  costBasis: number | null;
  update: { name?: string; assetClass?: string } | null;
}
export type FlowKind = 'deposit' | 'withdrawal' | 'transferIn' | 'transferOut' | 'buy' | 'sell';
export interface ImportFlow {
  kind: FlowKind;
  amount: number;
  description: string;
  otherAccountId: string | null;
  holdingId: string | null;
  quantity: number | null;
}
export interface ImportPlan {
  accountId: string | null;
  createAccount: { name: string; platform: string; kind: string; tracking: string; currency: string; eurPerUnit: number | null; opening: number | null } | null;
  tracking: string | null;
  cash: number | null;
  cashAdjust: number | null;
  lines: ImportLine[];
  flows: ImportFlow[];
  removeMissing: string[];
}

export type ImportResult = { accountId: string; created: string[]; changed: string[]; removed: string[]; movements: string[]; unchanged: number };

const FLOW_KINDS: FlowKind[] = ['deposit', 'withdrawal', 'transferIn', 'transferOut', 'buy', 'sell'];

function readFunding(raw: unknown): Funding | null {
  if (raw == null || raw === '') return null;
  if (raw === 'cash' || raw === 'new' || raw === 'history') return raw;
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
      // Saldo de partida explícito (listas de actividad: los movimientos se suman encima). Sin él, el efectivo observado.
      opening: fresh.balance == null || fresh.balance === '' ? null : asMoney(fresh.balance, 'El saldo de partida', true),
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
    const change: ImportChange | null = row.change === 'buy' || row.change === 'transfer' || row.change === 'sell' ? row.change : row.change == null || row.change === 'existing' ? 'existing' : null;
    if (!change) throw new HttpError(400, `${where}: el cambio tiene que ser existing, buy, transfer o sell.`);
    const rawUpdate = (row.update || null) as Record<string, unknown> | null;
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
      expectedQuantity: row.expectedQuantity == null || row.expectedQuantity === '' ? null : asMoney(row.expectedQuantity, `${where}: la cantidad que había`, true),
      unitMarketValue: asOptionalMoney(row.unitMarketValue, `${where}: el precio`),
      change,
      spentEur: asOptionalMoney(row.spentEur, `${where}: lo pagado`),
      receivedEur: asOptionalMoney(row.receivedEur, `${where}: lo cobrado`),
      funding: readFunding(row.funding),
      fromHoldingId: row.fromHoldingId ? (asId(row.fromHoldingId, `${where}: la pieza de origen`) as string) : null,
      toHoldingId: row.toHoldingId ? (asId(row.toHoldingId, `${where}: la pieza de destino`) as string) : null,
      costBasis: asOptionalMoney(row.costBasis, `${where}: el coste`),
      update: rawUpdate
        ? {
            ...(rawUpdate.name != null ? { name: asText(rawUpdate.name, `${where}: el nombre`, 80) } : {}),
            ...(rawUpdate.assetClass != null ? { assetClass: asClass(rawUpdate.assetClass) } : {}),
          }
        : null,
    };
    if (change === 'buy' && (!line.funding || !(line.spentEur && line.spentEur > 0))) throw new HttpError(400, `${where}: una compra necesita lo pagado y de dónde sale el dinero.`);
    if (change === 'transfer' && !line.fromHoldingId && !line.toHoldingId) throw new HttpError(400, `${where}: un traspaso necesita la pieza de origen o la de destino.`);
    if (change === 'sell' && !(line.receivedEur && line.receivedEur > 0)) throw new HttpError(400, `${where}: una venta necesita lo cobrado.`);
    return line;
  });
  const rawFlows = Array.isArray(body.flows) ? body.flows : [];
  if (rawFlows.length > 200) throw new HttpError(400, 'Demasiados movimientos en una captura.');
  const flows: ImportFlow[] = rawFlows.map((item: unknown, index: number) => {
    const row = (item || {}) as Record<string, unknown>;
    const where = `Movimiento ${index + 1}`;
    const kind = FLOW_KINDS.find((value) => value === row.kind);
    if (!kind) throw new HttpError(400, `${where}: tipo no válido.`);
    const flow: ImportFlow = {
      kind,
      amount: asMoney(row.amount, `${where}: el importe`),
      description: asText(row.description, `${where}: el concepto`, 500, false),
      otherAccountId: row.otherAccountId ? (asId(row.otherAccountId, `${where}: la otra cuenta`) as string) : null,
      holdingId: row.holdingId ? (asId(row.holdingId, `${where}: la pieza`) as string) : null,
      quantity: row.quantity == null ? null : asMoney(row.quantity, `${where}: la cantidad`),
    };
    if ((kind === 'transferIn' || kind === 'transferOut') && !flow.otherAccountId) throw new HttpError(400, `${where}: un traspaso necesita la otra cuenta.`);
    if ((kind === 'buy' || kind === 'sell') && (!flow.holdingId || !flow.quantity)) throw new HttpError(400, `${where}: una compra o venta necesita la pieza y la cantidad.`);
    return flow;
  });
  const tracking = rawAccount.tracking == null ? null : asTracking(rawAccount.tracking);
  const removeMissing = Array.isArray(body.removeMissing) ? body.removeMissing.map((id: unknown) => asId(id, 'La pieza a quitar') as string) : [];
  if (removeMissing.length && body.confirmRemoval !== true) throw new HttpError(400, 'Para quitar piezas que no salen en la captura hay que confirmarlo (confirmRemoval).');
  const cash = body.cash == null || body.cash === '' ? null : asMoney(body.cash, 'El efectivo', true);
  const cashAdjust = body.cashAdjust == null || body.cashAdjust === '' || body.cashAdjust === 0 ? null : Number(body.cashAdjust);
  if (cashAdjust != null && !Number.isFinite(cashAdjust)) throw new HttpError(400, 'El ajuste del efectivo no es válido.');
  if (cash != null && cashAdjust != null) throw new HttpError(400, 'O efectivo observado o ajuste, no los dos.');
  return { accountId, createAccount, tracking, cash, cashAdjust: cashAdjust == null ? null : roundMoney(cashAdjust), lines, flows, removeMissing };
}

/** La captura se revisó con unas cantidades; si cambiaron mientras tanto (otro dispositivo), no se aplica nada. */
function stale(index: number): HttpError {
  return new HttpError(409, `Línea ${index + 1}: la cartera ha cambiado mientras revisabas la captura. Vuelve a abrirla para revisarla con los datos actuales.`, 'stale_capture');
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
      if (plan.tracking && owned.tracking !== plan.tracking) await Account.updateOne({ _id: accountId, userId }, { $set: { tracking: plan.tracking } }).session(session);
    } else {
      // Cuenta nueva: su efectivo es patrimonio que ya existía (saldo de partida), no dinero nuevo.
      const { opening, ...fields } = plan.createAccount as NonNullable<ImportPlan['createAccount']>;
      const [fresh] = await Account.create([{ userId, ...fields, balance: opening ?? plan.cash ?? 0, notes: '', publicAddress: '' }], { session });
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
      if (line.expectedQuantity != null && Math.abs(holding.quantity - line.expectedQuantity) > EPS) throw stale(index);
      if (line.unitMarketValue != null && holding.priceSource !== 'market') {
        await Holding.updateOne({ _id: holdingId, userId }, { $set: { unitMarketValue: line.unitMarketValue, valuedAt: new Date() } }).session(session);
      }
      if (line.update && Object.keys(line.update).length) await Holding.updateOne({ _id: holdingId, userId }, { $set: line.update }).session(session);
      const delta = roundMoney(line.quantity - holding.quantity, 8);
      if (Math.abs(delta) < EPS) {
        result.unchanged += 1;
      } else if (line.change === 'transfer' && delta < 0) {
        // La moneda se va a otra pieza propia con su coste: no es una venta.
        if (!line.toHoldingId) throw stale(index);
        const to = await Holding.findOne({ _id: line.toHoldingId, userId }).session(session);
        if (!to) throw new HttpError(404, `Línea ${index + 1}: la pieza de destino no está.`);
        const value = roundMoney(Math.max(0.01, line.spentEur ?? -delta * (line.unitMarketValue ?? holding.unitMarketValue ?? 0)));
        record(await insertMovement(session, userId, { ...base, type: 'transfer', amount: value, description: holding.name, accountId, counterAccountId: String(to.accountId), holdingId, counterHoldingId: String(to._id), quantity: -delta }));
        result.changed.push(holdingId);
      } else if (line.change === 'sell') {
        if (delta > 0) throw stale(index);
        record(await insertMovement(session, userId, { ...base, type: 'sell', amount: line.receivedEur as number, currency: holding.currency || 'EUR', description: `Venta de ${holding.name}`.slice(0, 500), accountId, holdingId, quantity: -delta }));
        result.changed.push(holdingId);
      } else if ((line.change === 'buy' || line.change === 'transfer') && delta < 0) {
        throw stale(index);
      } else if (line.change === 'buy' && line.funding === 'history') {
        // Lote registrado sin efectivo (como el editor de piezas, B030 (1)): suma cantidad, coste y lote fiscal.
        const spent = line.spentEur as number;
        await Holding.updateOne(
          { _id: holdingId, userId },
          {
            $set: { quantity: roundMoney(holding.quantity + delta, 8), costBasis: roundMoney((holding.costBasis ?? 0) + spent) },
            $push: { buys: { at: new Date(), spentEur: spent, quantity: delta, unitPriceEur: roundMoney(spent / delta, 8), mode: 'manual', grain: null } },
          },
        ).session(session);
        result.changed.push(holdingId);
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
        if (!line.fromHoldingId) throw stale(index);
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
        record(await insertMovement(session, userId, { ...base, type: 'buy', amount: spent, currency: holding.currency || 'EUR', description: `Compra de ${holding.name}`.slice(0, 500), accountId, holdingId, quantity: delta }));
        result.changed.push(holdingId);
      }
      if (line.costBasis != null) {
        // Coste que el usuario ha revisado (ganancia de la foto): corrección con traza, sin efectivo.
        const now = await Holding.findOne({ _id: holdingId, userId }).session(session);
        if (now && Math.abs((now.costBasis ?? 0) - line.costBasis) >= 0.005) {
          await Holding.updateOne(
            { _id: holdingId, userId },
            { $set: { costBasis: line.costBasis }, $push: { corrections: { at: new Date(), quantityFrom: now.quantity, quantityTo: now.quantity, costFrom: now.costBasis ?? null, costTo: line.costBasis } } },
          ).session(session);
          if (!result.changed.includes(holdingId)) result.changed.push(holdingId);
        }
      }
      if (hooks.afterLine) await hooks.afterLine(index, session);
    }

    for (const flow of plan.flows) {
      // Lista de actividad: cada línea es un movimiento real del libro con las reglas del alta normal.
      if (flow.otherAccountId) {
        const other = await Account.findOne({ _id: flow.otherAccountId, userId }).session(session);
        if (!other) throw new HttpError(404, 'La otra cuenta de un traspaso no existe.');
      }
      const common = { ...base, amount: flow.amount, description: flow.description };
      if (flow.kind === 'deposit' || flow.kind === 'withdrawal') record(await insertMovement(session, userId, { ...common, type: flow.kind, accountId }));
      else if (flow.kind === 'transferIn') record(await insertMovement(session, userId, { ...common, type: 'transfer', accountId: flow.otherAccountId as string, counterAccountId: accountId }));
      else if (flow.kind === 'transferOut') record(await insertMovement(session, userId, { ...common, type: 'transfer', accountId, counterAccountId: flow.otherAccountId }));
      else {
        const coin = await Holding.findOne({ _id: flow.holdingId, userId, accountId }).session(session);
        if (!coin) throw new HttpError(404, 'La moneda de un movimiento no está en la cuenta.');
        record(await insertMovement(session, userId, { ...common, type: flow.kind, currency: coin.currency || 'EUR', accountId, holdingId: String(coin._id), quantity: flow.quantity }));
      }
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
    if (plan.cash != null && !plan.accountId) {
      // Cuenta nueva: lo observado es el saldo final. Lo que hayan movido las compras se compensa en el saldo de
      // partida (era patrimonio que ya estaba allí), sin inventar un ajuste en el libro.
      const now = await Account.findById(accountId).session(session);
      if (now && Math.abs(now.balance - plan.cash) >= 0.005) await Account.updateOne({ _id: accountId }, { $inc: { balance: roundMoney(plan.cash - now.balance) } }).session(session);
    }
    if (plan.cashAdjust != null) {
      const now = await Account.findById(accountId).session(session);
      if (now) await correctBalanceInSession(session, userId, accountId, roundMoney(now.balance + plan.cashAdjust));
    }
    return result;
  });
  await recordSnapshot(userId);
  if (!outcome.replayed) {
    // Cotización en vivo de las piezas nuevas (como el alta normal). Fuera de la transacción: es una llamada externa
    // y no mueve dinero; si falla, la pieza queda con el precio de la foto.
    for (const [index, line] of plan.lines.entries()) {
      const created = line.create && line.create.quoteSource && line.create.quoteId ? outcome.body.created[plan.lines.slice(0, index).filter((row) => !row.holdingId && row.create).length] : null;
      if (!created || !line.create?.quoteSource || !line.create.quoteId) continue;
      const source = line.create.quoteSource as QuoteSource;
      if (!isQuoteId(source, line.create.quoteId)) continue;
      try {
        await importEffects.attachQuote(userId, created, source, line.create.quoteId);
      } catch (error) {
        console.error('import: cotización', error instanceof Error ? error.message : error);
      }
    }
  }
  return outcome;
}
