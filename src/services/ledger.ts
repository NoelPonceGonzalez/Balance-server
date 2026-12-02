import mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Extra } from '../models/Extra.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { Plan } from '../models/Plan.js';
import { Wallet } from '../models/Wallet.js';
import { remindDuePayments } from './plan-reminders.js';
import { Snapshot } from '../models/Snapshot.js';
import { HttpError } from '../http.js';
import { User } from '../models/User.js';
import { Receipt } from '../models/Receipt.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import {
  addDays,
  allocationSlices,
  analyzeMovements,
  applyMovementToBooks,
  forecastPlan,
  previewPlan,
  movementFingerprint,
  planMonths,
  balanceMarked,
  pnlSlices,
  roundMoney,
  summarizeExtras,
  revertEffects,
  todayKey,
  valuePortfolio,
  variationFromSnapshots,
  type AccountSnap,
  type AppliedEffects,
  type PlanEvent,
  type Books,
  type HoldingSnap,
  type MovementDraft,
  type MovementSnap,
  type MovementType,
} from '../domain/finance.js';
import { sameMoney } from '../domain/precision.js';
import { PERIOD_TYPES, periodProblem, type MovementPeriod } from '../domain/period.js';
import { flowKindAllowed } from '../domain/flows.js';

type Session = mongoose.ClientSession;

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

export function snapAccount(doc: {
  _id: unknown;
  name: string;
  kind: AccountSnap['kind'];
  tracking: AccountSnap['tracking'];
  currency: string;
  balance: number;
  eurPerUnit?: number | null;
  balanceUpdatedAt?: Date | null;
}): AccountSnap {
  return {
    id: String(doc._id),
    name: doc.name,
    kind: doc.kind,
    tracking: doc.tracking,
    currency: doc.currency,
    balance: doc.balance,
    eurPerUnit: doc.currency === 'EUR' ? null : (doc.eurPerUnit ?? null),
    updatedAt: doc.balanceUpdatedAt ? new Date(doc.balanceUpdatedAt).toISOString() : null,
  };
}

export function snapHolding(doc: {
  _id: unknown;
  accountId: unknown;
  name: string;
  assetClass: HoldingSnap['assetClass'];
  currency: string;
  quantity: number;
  unitMarketValue?: number | null;
  costBasis?: number | null;
  eurPerUnit?: number | null;
  valuedAt?: Date | null;
  priceSource?: 'manual' | 'market' | null;
}): HoldingSnap {
  return {
    id: String(doc._id),
    accountId: String(doc.accountId),
    name: doc.name,
    assetClass: doc.assetClass,
    currency: doc.currency,
    quantity: doc.quantity,
    unitMarketValue: doc.unitMarketValue ?? null,
    priceSource: doc.priceSource === 'market' ? 'market' : 'manual',
    costBasis: doc.costBasis ?? null,
    eurPerUnit: doc.currency === 'EUR' ? null : (doc.eurPerUnit ?? null),
    valuedAt: doc.valuedAt ? new Date(doc.valuedAt).toISOString() : null,
  };
}

async function loadBooks(userId: string, session?: Session, includeArchived = false): Promise<Books> {
  const accountQuery = includeArchived ? { userId } : { userId, archived: { $ne: true } };
  const accounts = await Account.find(accountQuery).session(session ?? null);
  const ids = new Set(accounts.map((account) => String(account._id)));
  const holdings = await Holding.find({ userId, accountId: { $in: [...ids] } }).session(session ?? null);
  return { accounts: accounts.map(snapAccount), holdings: holdings.map(snapHolding) };
}

async function persistBooks(userId: string, before: Books, after: Books, session: Session) {
  const now = new Date();
  for (const account of after.accounts) {
    const prev = before.accounts.find((item) => item.id === account.id);
    if (!prev || prev.balance !== account.balance) {
      await Account.updateOne({ _id: account.id, userId }, { $set: { balance: account.balance, balanceUpdatedAt: now } }).session(session);
    }
  }
  for (const holding of after.holdings) {
    const prev = before.holdings.find((item) => item.id === holding.id);
    if (!prev || prev.quantity !== holding.quantity || prev.costBasis !== holding.costBasis) {
      await Holding.updateOne(
        { _id: holding.id, userId },
        { $set: { quantity: holding.quantity, costBasis: holding.costBasis } },
      ).session(session);
    }
  }
}

function readEffects(raw: unknown): AppliedEffects {
  const value = (raw ?? {}) as Partial<AppliedEffects>;
  return {
    applied: Boolean(value.applied),
    accountDeltas: Array.isArray(value.accountDeltas)
      ? value.accountDeltas.map((delta) => ({ accountId: String(delta.accountId), amount: Number(delta.amount) }))
      : [],
    holding: readHoldingEffect(value.holding),
    counterHolding: readHoldingEffect(value.counterHolding),
    costOfSold: value.costOfSold == null ? null : Number(value.costOfSold),
  };
}

function readHoldingEffect(raw: AppliedEffects['holding']): AppliedEffects['holding'] {
  if (!raw) return undefined;
  return {
    holdingId: String(raw.holdingId),
    quantityDelta: Number(raw.quantityDelta),
    costBasisDelta: raw.costBasisDelta == null ? null : Number(raw.costBasisDelta),
    clearMarket: false,
  };
}

export interface MovementInput {
  type: MovementType;
  date: string;
  amount: number;
  currency: string;
  eurPerUnit?: number | null;
  category?: string;
  description?: string;
  accountId: string;
  counterAccountId?: string | null;
  holdingId?: string | null;
  counterHoldingId?: string | null;
  quantity?: number | null;
  direction?: 'in' | 'out';
  fee?: number | null;
  applyToBalances: boolean;
  confirmDuplicate?: boolean;
  /** 5.H.2: periodo informativo de un ingreso o gasto agrupado. Ausente = no se toca al editar; null = se quita. */
  period?: MovementPeriod | null;
  /** 5.B.6: retención de un dividendo, informativa (el importe es lo cobrado). Ausente = no se toca al editar. */
  withholding?: number | null;
  /** MACROFASE 03 (2.1): significado financiero explícito. Ausente = no se toca al editar; null = se deduce. */
  flowKind?: string | null;
}

function draftOf(input: MovementInput): MovementDraft {
  return {
    type: input.type,
    amount: input.amount,
    accountId: input.accountId,
    counterAccountId: input.counterAccountId,
    holdingId: input.holdingId,
    counterHoldingId: input.counterHoldingId,
    quantity: input.quantity,
    applyToBalances: input.applyToBalances,
    direction: input.direction,
  };
}

function assertCurrency(books: Books, input: MovementInput) {
  if (!input.applyToBalances) return;
  const account = books.accounts.find((item) => item.id === input.accountId);
  if (!account) throw new HttpError(400, 'La cuenta no existe.');
  if (account.currency.toUpperCase() !== input.currency.toUpperCase()) {
    throw new HttpError(400, 'La moneda del movimiento no coincide con la de la cuenta.');
  }
}

async function timezoneOf(userId: string): Promise<string> {
  const user = await User.findById(userId).select('timezone');
  return user?.timezone || 'Europe/Madrid';
}

export async function recordSnapshot(userId: string) {
  const books = await loadBooks(userId);
  const portfolio = valuePortfolio(books.accounts, books.holdings);
  const valuedEur = portfolio.netWorth.eur;
  const day = todayKey(await timezoneOf(userId));
  await Snapshot.updateOne(
    { userId, day },
    {
      $set: {
        valuedEur,
        netWorthEur: portfolio.netWorth.complete ? valuedEur : null,
        complete: portfolio.netWorth.complete,
        availableEur: portfolio.available.eur,
        investedEur: portfolio.invested.eur,
        cryptoEur: portfolio.crypto.eur,
      },
    },
    { upsert: true },
  );
  return { day, portfolio };
}

export type SavedMovement = { id: string; warning: string | null };

export async function createMovement(userId: string, input: MovementInput): Promise<SavedMovement> {
  return (await createMovementOnce(userId, input, null)).body;
}

/**
 * Alta de un movimiento. Con clave de idempotencia (B018), un reintento de la misma operación devuelve
 * el resultado guardado en lugar de apuntarla otra vez; el registro de la clave va en la misma transacción.
 */
export async function createMovementOnce(userId: string, input: MovementInput, idem: IdempotencyRequest | null): Promise<Outcome<SavedMovement>> {
  const saved = await idempotentTransaction(userId, idem, 201, (session) => insertMovement(session, userId, input));
  await recordSnapshot(userId);
  return saved;
}

/** De dónde viene un movimiento. Una orden límite ejecutada lleva su orden: como mucho un movimiento por orden (RF1). */
export type MovementOrigin =
  | { source: 'manual' }
  | { source: 'limit'; limitOrderId: string }
  | { source: 'balance' }
  | { source: 'receipt'; receiptId: string }
  | { source: 'import'; importId: string; importKey: string };

/**
 * Alta dentro de una transacción ya abierta (la del llamante). Mismas reglas y mismos cálculos que el alta normal;
 * la usa la ejecución de órdenes límite para que movimiento, saldo, posición y estado de la orden vayan juntos.
 */
export async function insertMovement(
  session: Session,
  userId: string,
  input: MovementInput,
  origin: MovementOrigin = { source: 'manual' },
  options: { includeArchived?: boolean } = {},
): Promise<SavedMovement> {
    const books = await loadBooks(userId, session, options.includeArchived === true);
    assertCurrency(books, input);
    assertPeriod(input.period ?? null, input);
    if (!flowKindAllowed(input.type, input.flowKind)) throw new HttpError(400, 'Ese significado no encaja con el tipo de movimiento.', 'invalid_flow_kind');
    const fingerprint = movementFingerprint({
      accountId: input.accountId,
      type: input.type,
      date: input.date,
      amount: input.amount,
      currency: input.currency,
      description: input.description || '',
    });
    const duplicate = await Movement.findOne({ userId, fingerprint }).session(session);
    if (duplicate && !input.confirmDuplicate) {
      throw new HttpError(409, 'Ya hay un movimiento con la misma cuenta, fecha, importe y descripción.', 'duplicate');
    }
    const applied = applyMovementToBooks(books, draftOf(input));
    if ('error' in applied) throw new HttpError(400, applied.error);
    await persistBooks(userId, books, applied.books, session);
    const [doc] = await Movement.create(
      [
        {
          userId,
          ...input,
          period: input.period ?? undefined,
          flowKind: input.flowKind ?? undefined,
          currency: input.currency.toUpperCase(),
          fingerprint,
          ...origin,
          effects: applied.effects,
        },
      ],
      { session },
    );
    return { id: String(doc._id), warning: applied.effects.warning || null };
}

/** 5.H.2: mismas reglas para el alta y la edición, se llame desde la ruta o desde otro servicio. */
function assertPeriod(period: MovementPeriod | null, input: MovementInput) {
  if (!period) return;
  const problem = periodProblem(period, input.date, input.type);
  if (problem) throw new HttpError(400, problem, 'invalid_period');
}

/**
 * Periodo que queda tras editar: el que manda la edición; si no manda ninguno, el que ya tenía, salvo que
 * el movimiento deje de ser ingreso o gasto (entonces ya no resume nada y se quita).
 */
function periodAfterEdit(stored: unknown, input: MovementInput): MovementPeriod | null {
  if (input.period !== undefined) return input.period;
  if (!PERIOD_TYPES.has(input.type)) return null;
  const raw = stored as { kind?: string; from?: string; to?: string } | null | undefined;
  return raw?.kind && raw.from && raw.to ? { kind: raw.kind as MovementPeriod['kind'], from: raw.from, to: raw.to } : null;
}

export async function updateMovement(userId: string, id: string, input: MovementInput): Promise<SavedMovement> {
  return (await updateMovementOnce(userId, id, input, null)).body;
}

const LIMIT_MOVE_LOCKED =
  'Esta compra la apuntó una orden límite: no se puede borrar ni cambiar de tipo, cuenta o pieza. Se puede corregir el importe, la cantidad, la fecha o el texto.';

/** Mismo valor guardado: ObjectId, cadena o vacío. */
function sameRef(stored: unknown, next: unknown): boolean {
  const a = stored == null || stored === '' ? '' : String(stored);
  const b = next == null || next === '' ? '' : String(next);
  return a === b;
}

/**
 * 3.B (D083): el movimiento de una orden límite ejecutada es su ejecución. Cambiar qué es (tipo, cuentas, piezas,
 * si mueve el saldo) dejaría la orden «ejecutada» con una compra que ya no es la suya; borrarlo, sin compra.
 */
function assertLimitMoveEdit(current: { limitOrderId?: unknown; type: string; accountId: unknown; counterAccountId?: unknown; holdingId?: unknown; counterHoldingId?: unknown; applyToBalances?: boolean | null }, input: MovementInput) {
  if (!current.limitOrderId) return;
  const same =
    current.type === input.type &&
    sameRef(current.accountId, input.accountId) &&
    sameRef(current.counterAccountId, input.counterAccountId) &&
    sameRef(current.holdingId, input.holdingId) &&
    sameRef(current.counterHoldingId, input.counterHoldingId) &&
    (current.applyToBalances !== false) === input.applyToBalances;
  if (!same) throw new HttpError(409, LIMIT_MOVE_LOCKED, 'limit_order_movement');
}

/**
 * B020: al editar no se puede llevar un movimiento a una cuenta archivada (el alta tampoco lo permite).
 * Sí se puede seguir editando el de una cuenta que ya era suya aunque ahora esté archivada.
 */
async function assertNoNewArchived(session: Session, userId: string, current: { accountId: unknown; counterAccountId?: unknown }, input: MovementInput) {
  const own = new Set([current.accountId, current.counterAccountId].filter((value) => value != null && value !== '').map(String));
  const wanted = [input.accountId, input.counterAccountId].filter((value): value is string => Boolean(value) && !own.has(String(value)));
  if (!wanted.length) return;
  const archived = await Account.countDocuments({ _id: { $in: wanted }, userId, archived: true }).session(session);
  if (archived > 0) throw new HttpError(400, 'Esa cuenta está archivada. Para apuntar en ella, recupérala primero.');
}

export async function updateMovementOnce(userId: string, id: string, input: MovementInput, idem: IdempotencyRequest | null): Promise<Outcome<SavedMovement>> {
  const saved = await idempotentTransaction(userId, idem, 200, (session) => updateMovementInSession(session, userId, id, input));
  await recordSnapshot(userId);
  return saved;
}

/** Editar un movimiento dentro de la transacción del llamante (revertir + aplicar, con las mismas reglas). */
export async function updateMovementInSession(session: Session, userId: string, id: string, input: MovementInput): Promise<SavedMovement> {
  const current = await Movement.findOne({ _id: id, userId }).session(session);
  if (!current) throw new HttpError(404, 'Ese movimiento no existe.');
  assertLimitMoveEdit(current, input);
  await assertNoNewArchived(session, userId, current, input);
  const period = periodAfterEdit(current.get('period'), input);
  assertPeriod(period, input);
  // El significado guardado se conserva si sigue encajando con el tipo; si no, se quita (se volverá a deducir).
  if (input.flowKind !== undefined && !flowKindAllowed(input.type, input.flowKind)) throw new HttpError(400, 'Ese significado no encaja con el tipo de movimiento.', 'invalid_flow_kind');
  const storedKind = (current.get('flowKind') as string | null | undefined) ?? null;
  const flowKind = input.flowKind !== undefined ? input.flowKind : flowKindAllowed(input.type, storedKind) ? storedKind : null;
  const books = await loadBooks(userId, session, true);
  const reverted = revertEffects(books, readEffects(current.effects));
  if ('error' in reverted) throw new HttpError(400, reverted.error);
  assertCurrency(reverted, input);
  const applied = applyMovementToBooks(reverted, draftOf(input));
  if ('error' in applied) throw new HttpError(400, applied.error);
  await persistBooks(userId, books, applied.books, session);
  current.set({
    ...input,
    period: period ?? undefined,
    flowKind: flowKind ?? undefined,
    currency: input.currency.toUpperCase(),
    fingerprint: movementFingerprint({
      accountId: input.accountId,
      type: input.type,
      date: input.date,
      amount: input.amount,
      currency: input.currency,
      description: input.description || '',
    }),
    effects: applied.effects,
  });
  await current.save({ session });
  if (current.receiptId) {
    await Receipt.updateOne(
      { _id: current.receiptId, userId, 'lines.movementId': id },
      { $set: { 'lines.$.amount': input.amount, 'lines.$.name': (input.description || '').slice(0, 80) || 'Gasto' } },
    ).session(session);
  }
  return { id, warning: applied.effects.warning || null };
}

/**
 * Monedas en las que un ajuste de saldo es neutro para la renta (el informe fiscal las trata como dinero, no como
 * cripto: `FIAT` de `client/src/lib/tax-report.ts`). En el resto, el ajuste se leería como entrada o salida de cripto.
 */
const FIAT_BALANCE = new Set(['EUR', 'USD', 'GBP', 'CHF']);

export type BalanceCorrection = { movementId: string | null; balance: number };

/**
 * RF3: corregir a mano el saldo de una cuenta («el saldo es X») dentro de la transacción del llamante.
 * En moneda fiat se apunta como `adjustment` del libro (sube o baja la diferencia, `source: 'balance'`): queda rastro,
 * se puede deshacer borrando el ajuste y no cuenta como aportación ni como rentabilidad. El saldo final es el pedido.
 * En otras monedas (BTC, USDT…) se escribe directo como antes, hasta decidir cómo debe verlo la renta (B030).
 * Sin diferencia no se apunta nada, pero el saldo queda confirmado hoy (`balanceUpdatedAt`), como antes.
 */
export async function correctBalanceInSession(session: Session, userId: string, accountId: string, target: number): Promise<BalanceCorrection> {
  const account = await Account.findOne({ _id: accountId, userId }).session(session);
  if (!account) throw new HttpError(404, 'Esa cuenta no existe.');
  const currency = String(account.currency || 'EUR').toUpperCase();
  const delta = roundMoney(target - account.balance);
  if (!FIAT_BALANCE.has(currency) || sameMoney(delta, 0)) {
    const now = new Date();
    const trace = !FIAT_BALANCE.has(currency) && target !== account.balance
      ? { $push: { balanceCorrections: { at: now, from: account.balance, to: target, currency, eurPerUnit: account.eurPerUnit ?? null } } }
      : {};
    await Account.updateOne({ _id: accountId, userId }, { $set: { balance: target, balanceUpdatedAt: now }, ...trace }).session(session);
    return { movementId: null, balance: target };
  }
  const saved = await insertMovement(
    session,
    userId,
    {
      type: 'adjustment',
      date: todayKey(await timezoneOf(userId)),
      amount: Math.abs(delta),
      currency,
      eurPerUnit: currency === 'EUR' ? null : account.eurPerUnit ?? null,
      category: '',
      description: 'Saldo corregido',
      accountId,
      direction: delta > 0 ? 'in' : 'out',
      applyToBalances: true,
      confirmDuplicate: true,
    },
    { source: 'balance' },
    { includeArchived: true },
  );
  return { movementId: saved.id, balance: roundMoney(account.balance + delta) };
}

export type SavedSwap = { sell: SavedMovement; buy: SavedMovement };

/**
 * B020: «cambio» de una pieza por otra en la misma cuenta = venta + compra en UNA transacción.
 * Antes eran dos peticiones: si la compra fallaba, quedaba solo la venta. Cada pata usa las reglas del alta normal.
 */
export async function createSwapOnce(userId: string, sell: MovementInput, buy: MovementInput, idem: IdempotencyRequest | null): Promise<Outcome<SavedSwap>> {
  if (sell.type !== 'sell' || buy.type !== 'buy') throw new HttpError(400, 'Un cambio es una venta y una compra.');
  if (sell.accountId !== buy.accountId) throw new HttpError(400, 'Las dos piezas del cambio tienen que estar en la misma cuenta.');
  const saved = await idempotentTransaction(userId, idem, 201, async (session): Promise<SavedSwap> => {
    const sold = await insertMovement(session, userId, sell);
    const bought = await insertMovement(session, userId, buy);
    return { sell: sold, buy: bought };
  });
  await recordSnapshot(userId);
  return saved;
}

export async function deleteMovement(userId: string, id: string) {
  await deleteMovementOnce(userId, id, null);
}

export async function deleteMovementOnce(userId: string, id: string, idem: IdempotencyRequest | null): Promise<Outcome<{ ok: true }>> {
  const done = await idempotentTransaction(userId, idem, 200, async (session): Promise<{ ok: true }> => {
    await removeMovementInSession(session, userId, id);
    return { ok: true };
  });
  await recordSnapshot(userId);
  return done;
}

export type RemovedMovement = { id: string; type: string; date: string; amount: number; currency: string; quantity: number | null; accountId: string; holdingId: string | null };

/**
 * Deshace los efectos de un movimiento (saldo y pieza) y lo quita del libro, dentro de la transacción del llamante.
 * El de una orden límite solo se quita desde `undoLimitExecution` (`forLimitOrder`), nunca con el borrado normal.
 * Si después hubo operaciones que lo impiden (p. ej. ya se vendió lo comprado), falla con una explicación.
 */
export async function removeMovementInSession(session: Session, userId: string, id: string, forLimitOrder: string | null = null): Promise<RemovedMovement> {
  const current = await Movement.findOne({ _id: id, userId }).session(session);
  if (!current) throw new HttpError(404, 'Ese movimiento no existe.');
  if (current.limitOrderId && String(current.limitOrderId) !== forLimitOrder) throw new HttpError(409, LIMIT_MOVE_LOCKED, 'limit_order_movement');
  const books = await loadBooks(userId, session, true);
  const reverted = revertEffects(books, readEffects(current.effects));
  if ('error' in reverted) throw new HttpError(400, reverted.error, 'revert_blocked');
  await persistBooks(userId, books, reverted, session);
  await current.deleteOne({ session });
  if (current.receiptId) {
    // 3.F: el justificante deja de listar este gasto; sin gastos, ya no justifica nada y se quita.
    await Receipt.updateOne({ _id: current.receiptId, userId }, { $pull: { lines: { movementId: id } } }).session(session);
    await Receipt.deleteOne({ _id: current.receiptId, userId, lines: { $size: 0 } }).session(session);
  }
  return {
    id,
    type: current.type,
    date: current.date,
    amount: current.amount,
    currency: current.currency,
    quantity: current.quantity ?? null,
    accountId: String(current.accountId),
    holdingId: current.holdingId ? String(current.holdingId) : null,
  };
}

const PART_GROUP: Record<string, string> = {
  crypto: 'crypto',
  etf: 'etf',
  stock: 'stock',
  personal_good: 'personal_good',
  other: 'other',
};

function costInEur(holding: { costBasis?: number | null; currency: string; eurPerUnit?: number | null }): number | null {
  if (holding.costBasis == null || !Number.isFinite(holding.costBasis)) return null;
  if (holding.currency === 'EUR') return roundMoney(holding.costBasis);
  if (holding.eurPerUnit && holding.eurPerUnit > 0) return roundMoney(holding.costBasis * holding.eurPerUnit);
  return null;
}

function httpsImage(value?: string | null): string | null {
  return value && value.startsWith('https://') ? value : null;
}

function floatDetail(notes?: string | null): string {
  const match = (notes || '').match(/Float\s+(\d+\.\d+)/i);
  if (!match) return '';
  const rest = (notes || '')
    .slice((match.index ?? 0) + match[0].length)
    .replace(/^\.\s*/, '')
    .replace(/Paint\s+\d+\.?\s*/i, '')
    .replace(/Valor puesto a mano\.?/i, '')
    .trim()
    .replace(/\.$/, '');
  return rest ? `Float ${match[1]} · ${rest}` : `Float ${match[1]}`;
}

interface AccountMove {
  at: string;
  spentEur: number;
  quantity: number;
}

interface AccountPartRow {
  label: string;
  eur: number;
  group: string;
  section?: string;
  costEur: number | null;
  detail: string;
  image: string | null;
  id: string | null;
  quantity: number;
  followMarket: boolean;
  quoteSource: string | null;
  quoteId: string | null;
  moves: AccountMove[];
}

function accountParts(
  account: { _id: unknown; tracking: string; balance: number; currency: string; eurPerUnit?: number | null },
  holdings: {
    _id?: unknown;
    accountId: unknown;
    name?: string;
    assetClass: string;
    section?: string | null;
    quantity: number;
    unitMarketValue?: number | null;
    currency: string;
    eurPerUnit?: number | null;
    costBasis?: number | null;
    notes?: string | null;
    followMarket?: boolean | null;
    quoteImage?: string | null;
    quoteSource?: string | null;
    quoteId?: string | null;
    buys?: { at?: Date | string; spentEur?: number; quantity?: number }[];
  }[],
  valueEur: number | null,
): AccountPartRow[] {
  if (account.tracking !== 'positions') {
    return valueEur != null && valueEur > 0
      ? [{ label: 'Saldo', eur: valueEur, group: 'cash', costEur: null, detail: '', image: null, id: null, quantity: 0, followMarket: false, quoteSource: null, quoteId: null, moves: [] }]
      : [];
  }
  const parts: AccountPartRow[] = [];
  if (account.balance > 0 && (account.currency === 'EUR' || (account.eurPerUnit && account.eurPerUnit > 0))) {
    const liquid = account.currency === 'EUR' ? account.balance : account.balance * (account.eurPerUnit || 0);
    parts.push({ label: 'Líquido', eur: roundMoney(liquid), group: 'cash', costEur: null, detail: '', image: null, id: null, quantity: 0, followMarket: false, quoteSource: null, quoteId: null, moves: [] });
  }
  const grouped = new Map<string, AccountPartRow>();
  for (const holding of holdings) {
    if (String(holding.accountId) !== String(account._id) || !(holding.quantity > 0) || holding.unitMarketValue == null) continue;
    const native = holding.unitMarketValue * holding.quantity;
    const eur = holding.currency === 'EUR' ? native : holding.eurPerUnit && holding.eurPerUnit > 0 ? native * holding.eurPerUnit : null;
    if (eur == null) continue;
    const group = PART_GROUP[holding.assetClass] || 'other';
    const label = holding.name || 'Activo';
    const section = holding.section || '';
    const key = `${group}:${section}:${label}`;
    const cost = costInEur(holding);
    const image = httpsImage(holding.quoteImage);
    const moves = (holding.buys || []).flatMap((buy) => {
      const spent = typeof buy.spentEur === 'number' ? buy.spentEur : null;
      const at = buy.at ? new Date(buy.at).toISOString().slice(0, 10) : '';
      if (spent == null || !(spent > 0) || !at) return [];
      return [{ at, spentEur: roundMoney(spent), quantity: typeof buy.quantity === 'number' ? buy.quantity : 0 }];
    });
    const current = grouped.get(key);
    if (current) {
      current.eur = roundMoney(current.eur + eur);
      current.costEur = current.costEur == null || cost == null ? null : roundMoney(current.costEur + cost);
      current.quantity = roundMoney(current.quantity + holding.quantity, 8);
      if (current.image !== image) current.image = null;
      current.id = null;
      current.moves.push(...moves);
    } else {
      grouped.set(key, {
        label,
        eur: roundMoney(eur),
        group,
        section,
        costEur: cost,
        detail: floatDetail(holding.notes),
        image,
        id: holding._id == null ? null : String(holding._id),
        quantity: holding.quantity,
        followMarket: holding.followMarket !== false,
        quoteSource: holding.quoteSource || null,
        quoteId: holding.quoteId || null,
        moves,
      });
    }
  }
  for (const part of grouped.values()) {
    if (part.eur > 0) parts.push(part);
  }
  return parts;
}

type FixedStateRow = { kind: string; itemId: unknown; skippedDates?: string[]; cancelledFrom?: string | null };

/** MACROFASE 03 (2.2): estado efectivo de un fijo (omitidos y cancelación) guardado en el propio plan. */
function fixedStateOf(plan: { fixedState?: FixedStateRow[] | null }, kind: 'recurring' | 'interval', id: string | undefined): { skippedDates?: string[]; endsOn?: string | null } {
  if (!id) return {};
  const row = (plan.fixedState || []).find((entry) => entry.kind === kind && String(entry.itemId) === id);
  return row ? { skippedDates: row.skippedDates || [], endsOn: row.cancelledFrom || null } : {};
}

function markedLiquidity(
  plan: {
    startDate: string;
    targetAmount: number;
    targetDate: string;
    monthlySavings: number;
    salary?: number | null;
    savingsDay?: number | null;
    savingsPaid?: string[];
    savingsSkipped?: string[];
    savingsAdjustments?: { date: string; amount: number; name?: string }[];
    recurring?: { _id?: unknown; name?: string; amount: number; dayOfMonth: number; paidDates?: string[]; direction?: 'in' | 'out' }[];
    intervals?: { _id?: unknown; name?: string; amount: number; everyWeeks: number; startDate: string; paidDates?: string[]; direction?: 'in' | 'out' }[];
    plannedExpenses?: { _id?: unknown; name?: string; amount: number; date: string; paid?: boolean; surprise?: boolean; automatic?: boolean; image?: string }[];
    settled?: { key: string; done: boolean; amount?: number }[];
    incomes?: { _id?: unknown; name?: string; amount: number; date: string; status?: 'expected' | 'confirmed'; paid?: boolean; surprise?: boolean; automatic?: boolean; image?: string }[];
    fixedState?: FixedStateRow[] | null;
  },
  opening: number,
  today: string,
  includedUntil = '',
): { balance: number; flows: CashFlow[]; fixed: FixedRule[] } {
  const months = planMonths({
    openingBalance: opening,
    startDate: plan.startDate,
    targetAmount: plan.targetAmount,
    targetDate: plan.targetDate,
    monthlySavings: plan.monthlySavings,
    salary: plan.salary || 0,
    savingsDay: plan.savingsDay,
    savingsPaid: plan.savingsPaid || [],
    savingsSkipped: plan.savingsSkipped || [],
    savingsAdjustments: plan.savingsAdjustments || [],
    settled: (plan.settled || []).map((item) => ({ key: item.key, done: item.done === true, amount: item.amount || 0 })),
    includedUntil,
    recurring: (plan.recurring || []).map((item) => ({
      id: refId(item),
      name: item.name,
      amount: item.amount,
      dayOfMonth: item.dayOfMonth,
      paidDates: item.paidDates || [],
      direction: item.direction === 'in' ? 'in' as const : 'out' as const,
      ...fixedStateOf(plan, 'recurring', refId(item)),
    })),
    intervals: (plan.intervals || []).map((item) => ({
      id: refId(item),
      name: item.name,
      amount: item.amount,
      everyWeeks: item.everyWeeks,
      startDate: item.startDate,
      paidDates: item.paidDates || [],
      direction: item.direction === 'in' ? 'in' as const : 'out' as const,
      ...fixedStateOf(plan, 'interval', refId(item)),
    })),
    plannedExpenses: (plan.plannedExpenses || []).map((item) => ({
      id: refId(item),
      name: item.name,
      amount: item.amount,
      date: item.date,
      paid: item.paid === true,
      automatic: item.automatic === true || /^entrenador$/i.test(item.name || ''),
    })),
    incomes: (plan.incomes || []).map((item) => ({
      id: refId(item),
      name: item.name,
      amount: item.amount,
      date: item.date,
      status: item.status,
      paid: item.paid === true,
      automatic: item.automatic === true,
    })),
  }, today);
  const surprise = new Set<string>();
  const pictures = new Map<string, string>();
  for (const item of plan.plannedExpenses || []) {
    if (item._id == null) continue;
    const key = `expense:${String(item._id)}`;
    if (item.surprise) surprise.add(key);
    if (item.image) pictures.set(key, item.image);
  }
  for (const item of plan.incomes || []) {
    if (item._id == null) continue;
    const key = `income:${String(item._id)}`;
    if (item.surprise) surprise.add(key);
    if (item.image) pictures.set(key, item.image);
  }
  const flows: CashFlow[] = [];
  for (const month of months) {
    for (const line of month.lines) {
      if (line.amount == null || !line.day) continue;
      if (line.tone !== 'in' && line.tone !== 'out') continue;
      // En liquidez solo entra lo ya aceptado o lo que ya está dentro del efectivo.
      if (line.paid !== true && line.absorbed !== true) continue;
      const key = line.markKey || `${line.day}:${line.label}`;
      flows.push({
        day: line.day,
        label: line.label,
        amount: line.amount,
        key,
        surprise: surprise.has(key),
        absorbed: line.absorbed === true,
        open: line.paid !== true,
        automatic: line.automatic === true,
        image: pictures.get(key) || '',
      });
    }
  }
  const fixed: FixedRule[] = [];
  if (plan.monthlySavings > 0) {
    const day = plan.savingsDay && plan.savingsDay >= 1 && plan.savingsDay <= 31 ? Math.round(plan.savingsDay) : 31;
    fixed.push({
      label: (plan.salary || 0) > 0 ? 'Nómina · parte ahorro' : 'Ahorro del mes',
      amount: plan.monthlySavings,
      rhythm: `Cada día ${day}`,
    });
  }
  for (const item of plan.recurring || []) {
    const incoming = item.direction === 'in';
    const id = refId(item);
    fixed.push({ label: item.name || (incoming ? 'Entrada fija' : 'Gasto fijo'), amount: incoming ? item.amount : -item.amount, rhythm: `Cada día ${item.dayOfMonth}`, key: id ? `recurring:${id}` : undefined });
  }
  for (const item of plan.intervals || []) {
    const incoming = item.direction === 'in';
    const weeks = Math.max(1, Math.round(item.everyWeeks || 1));
    const id = refId(item);
    fixed.push({ label: item.name || (incoming ? 'Entrada fija' : 'Gasto fijo'), amount: incoming ? item.amount : -item.amount, rhythm: `Cada ${weeks} ${weeks === 1 ? 'semana' : 'semanas'}`, key: id ? `interval:${id}` : undefined });
  }
  for (const item of plan.plannedExpenses || []) {
    if (!(item.automatic === true || /^entrenador$/i.test(item.name || ''))) continue;
    fixed.push({ label: item.name || 'Gasto', amount: -item.amount, rhythm: `El ${spanishDay(String(item.date))}` });
  }
  return { balance: balanceMarked(months, today, opening), flows, fixed };
}

interface FixedRule {
  label: string;
  amount: number;
  rhythm: string;
  key?: string;
}

function spanishDay(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
  const names = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${day} ${names[(month || 1) - 1]} ${year}`;
}

interface CashFlow {
  day: string;
  label: string;
  amount: number;
  key: string;
  surprise: boolean;
  absorbed?: boolean;
  open?: boolean;
  automatic?: boolean;
  image?: string;
}

/**
 * Lo que el Resumen suma al efectivo de una cuenta sobre su saldo (apuntes de la libreta de la cuenta) y la liquidez
 * marcada por su plan. Una sola definición para el Resumen y para Wealth (5.A): las dos pantallas dan la misma cifra.
 */
export function cashShifts(
  accounts: { _id: unknown; tracking: string; currency: string; balance: number }[],
  wallets: { accountId: unknown; entries?: { direction: string; amount: number }[] | null }[],
  liquidityPlans: Parameters<typeof markedLiquidity>[0][],
  today: string,
) {
  const walletNet = new Map<string, number>();
  for (const book of wallets) {
    const net = (book.entries || []).reduce((sum, entry) => sum + (entry.direction === 'in' ? entry.amount : -entry.amount), 0);
    walletNet.set(String(book.accountId), roundMoney(net));
  }
  const markedCash = new Map<string, { balance: number; planId: string; flows: CashFlow[]; fixed: FixedRule[]; touched: boolean }>();
  for (const plan of liquidityPlans) {
    const links = ((plan as { linkedAccountIds?: unknown[] }).linkedAccountIds || []).map(String);
    if (links.length !== 1) continue;
    const linked = accounts.find((item) => String(item._id) === links[0]);
    if (!linked || linked.currency !== 'EUR') continue;
    const marked = markedLiquidity(plan, linked.balance, today, today);
    markedCash.set(links[0], { balance: marked.balance, planId: String((plan as { _id?: unknown })._id), flows: marked.flows, fixed: marked.fixed, touched: planHasCheck(plan as Parameters<typeof planHasCheck>[0]) });
  }
  const shifts = new Map<string, number>();
  for (const account of accounts) {
    const id = String(account._id);
    const marked = markedCash.get(id);
    const cashIsTheBalance = account.tracking !== 'positions';
    const noteShift = !cashIsTheBalance || account.currency !== 'EUR' || !(marked != null || account.balance > 0) ? 0 : walletNet.get(id) || 0;
    shifts.set(id, roundMoney(noteShift));
  }
  return { markedCash, shifts };
}

export async function getDashboard(userId: string, period: string) {
  const [user, accounts, holdingDocs, snapshots, movementDocs, extraDocs, liquidityPlans, wallets] = await Promise.all([
    User.findById(userId).select('timezone'),
    Account.find({ userId, archived: { $ne: true } }).sort({ name: 1 }).lean(),
    Holding.find({ userId }).lean(),
    Snapshot.find({ userId }).sort({ day: 1 }).lean(),
    Movement.find({ userId }).lean(),
    Extra.find({ userId }).sort({ createdAt: 1 }).lean(),
    Plan.find({ userId, kind: 'liquidez' }).lean(),
    Wallet.find({ userId }).lean(),
    remindDuePayments(userId),
  ]);
  const today = todayKey(user?.timezone || 'Europe/Madrid');
  const accountIds = new Set(accounts.map((account) => String(account._id)));
  const holdings = holdingDocs.filter((item) => accountIds.has(String(item.accountId)));
  const portfolio = valuePortfolio(accounts.map(snapAccount), holdings.map(snapHolding));
  const span: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 };
  const key = period === 'all' || period in span ? period : '30d';
  const fromDay = key === 'all' ? '0000-01-01' : addDays(today, -(span[key] ?? 30));
  const movements = movementDocs.filter((item) => item.date >= (fromDay === '0000-01-01' ? '0000-01-01' : fromDay) && item.date <= today);
  const flow = analyzeMovements(movements.map(toMovementSnap), fromDay === '0000-01-01' ? null : fromDay, today);
  const pnl = pnlSlices(accounts.map(snapAccount), holdings.map(snapHolding)).map((slice) => {
    const account = accounts.find((item) => String(item._id) === slice.accountId);
    return {
      key: slice.key,
      label: slice.label,
      eur: slice.eur,
      accountName: account?.name || '',
      platform: account?.platform || '',
      place: '',
    };
  });
  const extraSummary = summarizeExtras(
    extraDocs.map((item) => ({
      id: String(item._id),
      place: item.place,
      name: item.name,
      valueEur: item.valueEur,
      costEur: item.costEur ?? null,
      // Desde D093 se guardan; los extras anteriores no los tienen (= sigue y cuenta, como siempre).
      track: item.track,
      counts: item.counts,
    })),
  );
  pnl.push(...extraSummary.pnl);

  const { markedCash, shifts } = cashShifts(accounts, wallets, liquidityPlans, today);
  let cashDelta = 0;
  const accountViews = accounts.map((account) => {
    const id = String(account._id);
    const lines = portfolio.lines.filter((line) => line.accountId === id);
    const partial = lines.some((line) => line.eur == null);
    const rawValue = partial ? null : lines.reduce((sum, line) => sum + (line.eur || 0), 0);
    const marked = markedCash.get(id);
    const shift = shifts.get(id) || 0;
    if (rawValue != null && shift !== 0) cashDelta += shift;
    const valueEur = rawValue == null ? null : roundMoney(rawValue + shift);
    const updated = account.balanceUpdatedAt || account.updatedAt;
    const shownBalance = roundMoney(account.balance + shift);
    const shown = shift === 0 ? account : { ...account, balance: shownBalance };
    return {
      id,
      name: account.name,
      platform: account.platform,
      kind: account.kind,
      tracking: account.tracking,
      currency: account.currency,
      balance: account.balance,
      valueEur,
      updatedAt: updated ? new Date(updated).toISOString() : null,
      stale: updated ? Date.now() - new Date(updated).getTime() > STALE_MS : false,
      parts: accountParts(shown, holdings, valueEur),
      sections: (account as { sections?: string[] }).sections || [],
      planId: marked?.planId || null,
      flows: marked?.flows || [],
      fixed: marked?.fixed || [],
    };
  });
  const shownEur = roundMoney(portfolio.netWorth.eur + cashDelta);
  const variation = variationFromSnapshots(
    snapshots.map((item) => ({ day: item.day, netWorthEur: item.netWorthEur ?? null })),
    today,
    portfolio.netWorth.complete ? shownEur : null,
    fromDay,
  );
  void Snapshot.updateOne(
    { userId, day: today },
    {
      $set: {
        valuedEur: shownEur,
        netWorthEur: portfolio.netWorth.complete ? shownEur : null,
        complete: portfolio.netWorth.complete,
        availableEur: portfolio.available.eur,
        investedEur: portfolio.invested.eur,
        cryptoEur: portfolio.crypto.eur,
      },
    },
    { upsert: true },
  ).catch(() => undefined);

  return {
    today,
    period: key,
    currency: 'EUR',
    netWorth: { ...portfolio.netWorth, eur: shownEur },
    available: portfolio.available,
    invested: portfolio.invested,
    crypto: portfolio.crypto,
    personalGoods: portfolio.personalGoods,
    unrealized: { eur: portfolio.unrealized.eur, complete: portfolio.unrealized.complete, excluded: portfolio.unrealized.excluded },
    contributions: { eur: flow.contributions.eur, complete: flow.contributions.complete },
    realized: { eur: flow.realized.eur, complete: flow.realized.complete },
    fees: { eur: flow.fees.eur, complete: flow.fees.complete },
    variation,
    series: (() => {
      // Un año entero: Hoy, Semana, Mes, 6 meses y Año recortan esta línea.
      const seriesFrom = addDays(today, -365);
      const points = snapshots
        .filter((item) => item.day >= seriesFrom && item.day <= today && item.day !== today)
        .map((item) => ({ day: item.day, eur: item.valuedEur, complete: item.complete }));
      if (today >= fromDay) points.push({ day: today, eur: shownEur, complete: portfolio.netWorth.complete });
      return points;
    })(),
    allocation: allocationSlices(portfolio),
    pnl,
    extras: extraDocs.map((item) => ({
      id: String(item._id),
      place: item.place,
      name: item.name,
      valueEur: item.valueEur,
      costEur: item.costEur ?? null,
      imageUrl: item.imageUrl || '',
      boughtOn: item.boughtOn || '',
      track: item.track === true,
      counts: item.counts !== false,
    })),
    accounts: accountViews,
    warnings: portfolio.warnings,
    hasAccounts: accounts.length > 0 || extraDocs.length > 0,
  };
}

function toMovementSnap(doc: {
  _id: unknown;
  type: MovementType;
  date: string;
  amount: number;
  currency: string;
  eurPerUnit?: number | null;
  accountId: unknown;
  counterAccountId?: unknown;
  effects?: { costOfSold?: number | null } | null;
  fee?: number | null;
}): MovementSnap {
  return {
    id: String(doc._id),
    type: doc.type,
    date: doc.date,
    amount: doc.amount,
    currency: doc.currency,
    eurPerUnit: doc.currency === 'EUR' ? null : (doc.eurPerUnit ?? null),
    accountId: String(doc.accountId),
    counterAccountId: doc.counterAccountId ? String(doc.counterAccountId) : null,
    costOfSold: doc.effects?.costOfSold ?? null,
    fee: doc.fee ?? null,
  };
}

function refId(item: { _id?: unknown; id?: string }): string | undefined {
  const value = item.id || item._id;
  return value ? String(value) : undefined;
}

function moneyEur(amount: number, currency: string, eurPerUnit?: number | null): number | null {
  if (currency === 'EUR') return amount;
  if (eurPerUnit && eurPerUnit > 0) return amount * eurPerUnit;
  return null;
}

function fieldClass(field: string): string | null {
  const key = field.trim().toLowerCase();
  if (!key) return null;
  if (key === 'etf') return 'etf';
  if (key === 'fondos' || key === 'fondo') return 'other';
  if (key === 'cripto' || key === 'crypto') return 'crypto';
  if (key === 'acciones' || key === 'accion') return 'stock';
  if (key === 'bienes') return 'personal_good';
  return key;
}

function sliceOf(
  accounts: { id: string; name: string; currency: string; balance: number; eurPerUnit?: number | null }[],
  holdings: { accountId: string; assetClass: string; quantity: number; unitMarketValue?: number | null; currency: string; eurPerUnit?: number | null }[],
  kind: 'patrimonio' | 'liquidez' | 'inversion',
  field: string,
): { amount: number; label: string; incomplete: boolean; pieces: { group: string; eur: number }[] } | null {
  const names = accounts.map((account) => account.name).join(' y ');
  let incomplete = false;
  const liquid = accounts.reduce((sum, account) => {
    const eur = moneyEur(account.balance, account.currency, account.eurPerUnit);
    if (eur == null) {
      incomplete = true;
      return sum;
    }
    return sum + eur;
  }, 0);
  const wanted = kind === 'inversion' ? fieldClass(field) : null;
  const grouped = new Map<string, number>();
  let invested = 0;
  for (const holding of holdings) {
    if (!accounts.some((account) => account.id === holding.accountId)) continue;
    if (wanted && holding.assetClass !== wanted) continue;
    if (!(holding.quantity > 0)) continue;
    if (holding.unitMarketValue == null) {
      incomplete = true;
      continue;
    }
    const eur = moneyEur(holding.unitMarketValue * holding.quantity, holding.currency, holding.eurPerUnit);
    if (eur == null) {
      incomplete = true;
      continue;
    }
    invested += eur;
    const group = holding.assetClass === 'crypto' || holding.assetClass === 'stock' || holding.assetClass === 'etf' ? holding.assetClass : 'other';
    grouped.set(group, (grouped.get(group) || 0) + eur);
  }
  const pieces: { group: string; eur: number }[] = [];
  if (kind !== 'inversion') pieces.push({ group: 'cash', eur: roundMoney(liquid) });
  for (const group of ['crypto', 'etf', 'stock', 'other']) {
    const eur = grouped.get(group);
    if (eur) pieces.push({ group, eur: roundMoney(eur) });
  }
  if (kind === 'liquidez') {
    return { amount: roundMoney(liquid), label: `la liquidez de ${names}`, incomplete, pieces: pieces.filter((piece) => piece.group === 'cash') };
  }
  if (kind === 'inversion') {
    const what = field.trim() || 'la inversión';
    return { amount: roundMoney(invested), label: `${what} de ${names}`, incomplete, pieces };
  }
  return { amount: roundMoney(liquid + invested), label: names, incomplete, pieces };
}

function planHasCheck(plan: {
  savingsPaid?: string[];
  settled?: { done?: boolean }[];
  plannedExpenses?: { paid?: boolean }[];
  incomes?: { paid?: boolean }[];
  recurring?: { paidDates?: string[] }[];
  intervals?: { paidDates?: string[] }[];
}): boolean {
  if ((plan.savingsPaid || []).length > 0) return true;
  if ((plan.settled || []).some((item) => item.done === true)) return true;
  if ((plan.plannedExpenses || []).some((item) => item.paid === true)) return true;
  if ((plan.incomes || []).some((item) => item.paid === true)) return true;
  if ((plan.recurring || []).some((item) => (item.paidDates || []).length > 0)) return true;
  if ((plan.intervals || []).some((item) => (item.paidDates || []).length > 0)) return true;
  return false;
}

type CashWish = { key: string; amount: number; direction: 'in' | 'out'; date: string; name: string };

function wishesOf(plan: {
  name?: string;
  monthlySavings?: number;
  savingsPaid?: string[];
  savingsAdjustments?: { date: string; amount: number; name?: string }[];
  settled?: { key: string; done?: boolean; amount?: number }[];
  recurring?: { _id?: unknown; name?: string; amount: number; paidDates?: string[]; direction?: 'in' | 'out' }[];
  intervals?: { _id?: unknown; name?: string; amount: number; paidDates?: string[]; direction?: 'in' | 'out' }[];
  plannedExpenses?: { _id?: unknown; name?: string; amount: number; date: string; paid?: boolean }[];
  incomes?: { _id?: unknown; name?: string; amount: number; date: string; paid?: boolean }[];
}): CashWish[] {
  const settled = new Map((plan.settled || []).map((item) => [item.key, item]));
  const amountOf = (key: string, fallback: number) => {
    const row = settled.get(key);
    return row?.done && (row.amount || 0) > 0 ? row.amount || 0 : fallback;
  };
  const wishes: CashWish[] = [];
  const push = (wish: CashWish) => {
    if (!(wish.amount > 0) || !wish.date) return;
    wishes.push(wish);
  };
  for (const item of plan.plannedExpenses || []) {
    const key = `expense:${String(item._id)}`;
    if (item.paid !== true && settled.get(key)?.done !== true) continue;
    push({ key, amount: item.amount, direction: 'out', date: String(item.date).slice(0, 10), name: item.name || 'Gasto' });
  }
  for (const item of plan.incomes || []) {
    const key = `income:${String(item._id)}`;
    if (item.paid !== true && settled.get(key)?.done !== true) continue;
    push({ key, amount: item.amount, direction: 'in', date: String(item.date).slice(0, 10), name: item.name || 'Ingreso' });
  }
  for (const day of plan.savingsPaid || []) {
    const key = `savings:${day}`;
    const adjustment = (plan.savingsAdjustments || []).find((item) => item.date.slice(0, 10) === day);
    push({ key, amount: amountOf(key, adjustment?.amount || plan.monthlySavings || 0), direction: 'in', date: day.slice(0, 10), name: adjustment?.name || 'Ahorro' });
  }
  const dated = (
    kind: 'recurring' | 'interval',
    list: { _id?: unknown; name?: string; amount: number; paidDates?: string[]; direction?: 'in' | 'out' }[] | undefined,
  ) => {
    for (const item of list || []) {
      for (const day of item.paidDates || []) {
        const key = `${kind}:${String(item._id)}:${day}`;
        if (settled.get(key)?.done === false) continue;
        push({
          key,
          amount: amountOf(key, item.amount),
          direction: item.direction === 'in' ? 'in' : 'out',
          date: day.slice(0, 10),
          name: item.name || (item.direction === 'in' ? 'Entrada' : 'Gasto'),
        });
      }
    }
  };
  dated('recurring', plan.recurring);
  dated('interval', plan.intervals);
  for (const row of plan.settled || []) {
    if (row.done !== true || !(row.amount && row.amount > 0) || wishes.some((item) => item.key === row.key)) continue;
    const [kind, id, occurrence] = row.key.split(':');
    if (kind !== 'recurring' && kind !== 'interval' && kind !== 'savings') continue;
    const list = kind === 'recurring' ? plan.recurring : plan.intervals;
    const item = (list || []).find((entry) => String(entry._id) === id);
    if (kind !== 'savings' && !item) continue;
    push({
      key: row.key,
      amount: row.amount,
      direction: kind === 'savings' || item?.direction === 'in' ? 'in' : 'out',
      date: (kind === 'savings' ? id : occurrence || '').slice(0, 10),
      name: item?.name || 'Ahorro',
    });
  }
  return wishes;
}

async function forgetMove(session: Session, userId: string, movementId: string) {
  try {
    await removeMovementInSession(session, userId, movementId);
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 404) throw err;
  }
}

/**
 * El check entra o sale de la cartera elegida. Quitar el check devuelve el dinero.
 * B027 (3.G): movimientos y `cashMoves` del plan en UNA transacción. Antes, si el plan no se guardaba después de
 * apuntar, la siguiente conciliación volvía a apuntar el mismo dinero.
 */
export async function alignPlanCash(userId: string, planId: string) {
  const outcome = await idempotentTransaction(userId, null, 200, (session) => alignPlanCashInSession(session, userId, planId));
  if (outcome.body.changed) await recordSnapshot(userId);
}

async function alignPlanCashInSession(session: Session, userId: string, planId: string): Promise<{ changed: boolean }> {
  const plan = await Plan.findOne({ _id: planId, userId }).session(session);
  if (!plan || plan.kind === 'gastos') return { changed: false };
  const links = (plan.linkedAccountIds || []).map(String);
  const account = links.length === 1 ? await Account.findOne({ _id: links[0], userId, archived: { $ne: true } }).session(session) : null;
  const can = Boolean(account && account.currency === 'EUR');
  const wishes = can ? wishesOf(plan) : [];
  if (!plan.cashMoves) plan.set('cashMoves', []);
  const current = plan.cashMoves || [];
  const same = (wish: CashWish, move: { amount: number; date: string; direction: string }) =>
    move.amount === wish.amount && move.date === wish.date && move.direction === wish.direction;
  for (const move of current) {
    const next = wishes.find((item) => item.key === move.key);
    if (!next || !same(next, move)) await forgetMove(session, userId, move.movementId);
  }
  const kept: { key: string; movementId: string; amount: number; date: string; direction: 'in' | 'out' }[] = [];
  for (const move of current) {
    const next = wishes.find((item) => item.key === move.key);
    if (next && same(next, move)) kept.push({ key: move.key, movementId: move.movementId, amount: move.amount, date: move.date, direction: move.direction === 'in' ? 'in' : 'out' });
  }
  if (account && can) {
    for (const wish of wishes) {
      if (kept.some((item) => item.key === wish.key)) continue;
      const saved = await insertMovement(session, userId, {
        type: wish.direction === 'in' ? 'income' : 'expense',
        date: wish.date,
        amount: wish.amount,
        currency: 'EUR',
        category: '',
        description: `${plan.name}: ${wish.name}`.slice(0, 500),
        accountId: String(account._id),
        applyToBalances: true,
        confirmDuplicate: true,
      });
      kept.push({ key: wish.key, movementId: saved.id, amount: wish.amount, date: wish.date, direction: wish.direction });
    }
  }
  const before = current.map((item) => `${item.key}:${item.movementId}:${item.amount}:${item.date}:${item.direction}`).join('|');
  const after = kept.map((item) => `${item.key}:${item.movementId}:${item.amount}:${item.date}:${item.direction}`).join('|');
  if (before !== after) {
    plan.cashMoves.splice(0, plan.cashMoves.length, ...kept);
    await plan.save({ session });
  }
  return { changed: before !== after };
}

export async function releasePlanCash(userId: string, planId: string) {
  await idempotentTransaction(userId, null, 200, async (session) => {
    const plan = await Plan.findOne({ _id: planId, userId }).session(session);
    if (!plan) return null;
    for (const move of plan.cashMoves || []) await forgetMove(session, userId, move.movementId);
    return null;
  });
  await recordSnapshot(userId);
}

const MOVE_LABEL: Record<string, string> = {
  income: 'Ingreso',
  expense: 'Gasto',
  buy: 'Compra',
  sell: 'Venta',
  fee: 'Comisión',
  transfer: 'Traspaso',
  deposit: 'Ingreso',
  withdrawal: 'Retirada',
  reward: 'Interés',
  adjustment: 'Ajuste',
};

type OutsideMove = { id: string; name: string; amount: number; date: string; paid: true; absorbed: true };

/** Lo que ha movido el efectivo de la cuenta del plan sin salir del plan: ya está en el saldo, se enseña y no se resta otra vez. */
async function outsideMoves(userId: string, accountId: string, from: string, today: string): Promise<{ expenses: OutsideMove[]; incomes: OutsideMove[] }> {
  const [rows, plans] = await Promise.all([
    Movement.find({ userId, date: { $gte: from.slice(0, 10), $lte: today }, $or: [{ accountId }, { counterAccountId: accountId }] })
      .select('type date description effects')
      .lean(),
    Plan.find({ userId }).select('cashMoves').lean(),
  ]);
  const fromPlans = new Set(plans.flatMap((plan) => (plan.cashMoves || []).map((move) => String(move.movementId))));
  const expenses: OutsideMove[] = [];
  const incomes: OutsideMove[] = [];
  for (const row of rows) {
    if (fromPlans.has(String(row._id))) continue;
    const effects = row.effects as { applied?: boolean; accountDeltas?: { accountId: string; amount: number }[] } | null;
    if (!effects?.applied) continue;
    const delta = roundMoney((effects.accountDeltas || []).filter((item) => String(item.accountId) === accountId).reduce((sum, item) => sum + Number(item.amount || 0), 0));
    if (sameMoney(delta, 0)) continue;
    const item: OutsideMove = {
      id: `move:${String(row._id)}`,
      name: row.description?.trim() || MOVE_LABEL[row.type] || 'Movimiento',
      amount: Math.abs(delta),
      date: String(row.date).slice(0, 10),
      paid: true,
      absorbed: true,
    };
    (delta < 0 ? expenses : incomes).push(item);
  }
  return { expenses, incomes };
}

export async function forecastForPlan(
  plan: {
    _id?: unknown;
    fixedState?: FixedStateRow[] | null;
    openingBalance: number;
    kind?: string;
    field?: string;
    startDate: string;
    targetAmount: number;
    targetDate: string;
    monthlySavings: number;
    salary?: number;
    savingsPaid?: string[];
    savingsSkipped?: string[];
    savingsAdjustments?: { date: string; amount: number; name?: string }[];
    settled?: { key: string; done: boolean; amount?: number }[];
    linkedAccountIds?: unknown[];
    manualRealBalance?: number | null;
    savingsDay?: number | null;
    recurring?: { _id?: unknown; id?: string; name?: string; amount: number; dayOfMonth: number; paidDates?: string[]; direction?: 'in' | 'out' }[];
    intervals?: { _id?: unknown; id?: string; name?: string; amount: number; everyWeeks: number; startDate: string; paidDates?: string[]; direction?: 'in' | 'out' }[];
    plannedExpenses?: { _id?: unknown; id?: string; name?: string; amount: number; date: string; paid?: boolean; automatic?: boolean }[];
    incomes?: { _id?: unknown; id?: string; name?: string; amount: number; date: string; status?: 'expected' | 'confirmed'; paid?: boolean; automatic?: boolean }[];
    scenarios?: { _id?: unknown; name: string; monthlySavings: number }[];
  },
  userId: string,
  shared?: { timezone: string; books: Books | null },
  options?: { trial?: { date: string; amount: number; direction: 'in' | 'out'; name: string } },
) {
  if (plan.kind === 'gastos') {
    const timezone = shared?.timezone || (await User.findById(userId).select('timezone'))?.timezone || 'Europe/Madrid';
    return {
      plannedToday: 0,
      plannedWithExpectedToday: 0,
      balanceYesterday: 0,
      today: todayKey(timezone),
      realBalance: null,
      anchor: null,
      deviationEur: 0,
      compliancePct: null,
      onTrack: true,
      estimatedDate: null,
      extraMonths: null,
      extraMonthlyToRecover: null,
      gapAtTarget: 0,
      series: [],
      months: [],
      scenarios: [],
      notes: [],
    };
  }
  const timezone = shared?.timezone || (await User.findById(userId).select('timezone'))?.timezone || 'Europe/Madrid';
  const today = todayKey(timezone);
  let real: number | null = plan.manualRealBalance ?? null;
  const notes: string[] = [];
  const links = (plan.linkedAccountIds || []).map(String);
  if (plan._id && !options?.trial) await alignPlanCash(userId, String(plan._id));
  const books = links.length ? await loadBooks(userId) : shared ? shared.books : null;
  const linked = books ? books.accounts.filter((account) => links.includes(account.id)) : [];
  if (links.length) {
    if (linked.length !== links.length) notes.push('Alguna cuenta vinculada ya no está disponible.');
    const missingFx = linked.filter((account) => account.currency !== 'EUR' && !(account.eurPerUnit && account.eurPerUnit > 0));
    if (missingFx.length) {
      real = null;
      notes.push('El saldo real no está cerrado: hay cuentas vinculadas sin tipo de cambio a euros.');
    } else {
      real = linked.reduce((sum, account) => {
        const rate = account.currency === 'EUR' ? 1 : account.eurPerUnit || 0;
        return sum + account.balance * rate;
      }, 0);
      notes.push('El saldo real es el efectivo de las cuentas vinculadas, sin valorar los activos por el precio de mercado.');
    }
  }
  const kind = plan.kind === 'liquidez' || plan.kind === 'inversion' ? plan.kind : 'patrimonio';
  const slice = books && linked.length ? sliceOf(linked, books.holdings, kind, plan.field || '') : null;
  const opening = slice && !slice.incomplete ? slice.amount : plan.openingBalance;
  if (slice?.incomplete) notes.push('El plan no puede usar ese sitio hasta que el importe esté en euros.');
  const mirrored = linked.length === 1 && linked[0]?.currency === 'EUR';
  // El plan enlazado no lleva un saldo propio. Liquidez lee el efectivo; inversión, la cripto,
  // el ETF o las acciones; patrimonio, los dos. Lo de hoy hacia atrás ya está en esa cifra.
  const followsWallet = Boolean(slice && !slice.incomplete && linked.length);
  const includedUntil = followsWallet ? today : '';
  const outside = mirrored && kind === 'liquidez' && plan._id
    ? await outsideMoves(userId, linked[0].id, plan.startDate, today)
    : { expenses: [], incomes: [] };
  const input = {
      openingBalance: opening,
      startDate: plan.startDate,
      targetAmount: plan.targetAmount,
      targetDate: plan.targetDate,
      monthlySavings: plan.monthlySavings,
      salary: plan.salary || 0,
      savingsDay: plan.savingsDay,
      savingsPaid: plan.savingsPaid || [],
      savingsSkipped: plan.savingsSkipped || [],
      savingsAdjustments: plan.savingsAdjustments || [],
      settled: (plan.settled || []).map((item) => ({ key: item.key, done: item.done === true, amount: item.amount || 0 })),
      includedUntil,
      mirrored,
      recurring: (plan.recurring || []).map((item) => ({
        id: refId(item),
        name: item.name,
        amount: item.amount,
        dayOfMonth: item.dayOfMonth,
        paidDates: item.paidDates || [],
        direction: item.direction === 'in' ? 'in' as const : 'out' as const,
        ...fixedStateOf(plan, 'recurring', refId(item)),
      })),
      intervals: (plan.intervals || []).map((item) => ({
        id: refId(item),
        name: item.name,
        amount: item.amount,
        everyWeeks: item.everyWeeks,
        startDate: item.startDate,
        paidDates: item.paidDates || [],
        direction: item.direction === 'in' ? 'in' as const : 'out' as const,
        ...fixedStateOf(plan, 'interval', refId(item)),
      })),
      plannedExpenses: (plan.plannedExpenses || []).map((item): PlanEvent => {
        const automatic = item.automatic === true || /^entrenador$/i.test(item.name || '');
        return {
          id: refId(item),
          name: item.name,
          amount: item.amount,
          date: item.date,
          paid: item.paid === true,
          automatic,
        };
      }).concat(outside.expenses),
      incomes: (plan.incomes || []).map((item): PlanEvent => ({
        id: refId(item),
        name: item.name,
        amount: item.amount,
        date: item.date,
        status: item.status,
        paid: item.paid === true,
        automatic: item.automatic === true,
      })).concat(outside.incomes),
      scenarios: (plan.scenarios || []).map((item) => ({
        id: String(item._id),
        name: item.name,
        monthlySavings: item.monthlySavings,
      })),
    };
  const forecast = options?.trial ? previewPlan(input, real, today, options.trial) : forecastPlan(input, real, today);
  return {
    ...forecast,
    realBalance: real,
    notes: [...forecast.notes, ...notes],
    today,
    anchor: slice && !slice.incomplete ? { amount: slice.amount, label: slice.label, pieces: slice.pieces } : null,
    site: books && linked.length ? sliceOf(linked, books.holdings, 'patrimonio', '')?.pieces || [] : [],
  };
}

export async function forecastPlanList<T extends Parameters<typeof forecastForPlan>[0]>(userId: string, plans: T[]) {
  const [user, books] = await Promise.all([
    User.findById(userId).select('timezone'),
    loadBooks(userId),
  ]);
  const shared = { timezone: user?.timezone || 'Europe/Madrid', books };
  const withForecast = [];
  for (const plan of plans) withForecast.push({ plan, forecast: await forecastForPlan(plan, userId, shared) });
  return withForecast;
}