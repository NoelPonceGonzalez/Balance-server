import { limitFill, type LimitAsset, type LimitCurrency } from '../domain/limits.js';
import { todayKey } from '../domain/finance.js';
import { HttpError } from '../http.js';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { LimitOrder } from '../models/LimitOrder.js';
import { Movement } from '../models/Movement.js';
import { Notification } from '../models/Notification.js';
import { Quote } from '../models/Quote.js';
import { User } from '../models/User.js';
import { asId, asMoney } from '../validate.js';
import { insertMovement, recordSnapshot, removeMovementInSession } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import { isDuplicateKeyError } from '../domain/idempotency.js';
import { requireIndexes } from './required-indexes.js';
import type mongoose from 'mongoose';
import { syncInvestPlans } from './invest-watch.js';
import { sendToUser } from './push.js';
import { eurosText } from '../domain/notice-text.js';
import { amountFormat } from '../domain/money-text.js';

const NAMES: Record<LimitAsset, string> = { bitcoin: 'Bitcoin', ethereum: 'Ethereum' };
const FRESH_MS = 20 * 60 * 1000;
const FX_MS = 6 * 60 * 60 * 1000;

let usdPerEur = 0;
let fxAt = 0;

export function holdingAsset(holding: { quoteId?: string | null; symbol?: string | null; name?: string | null }): LimitAsset | null {
  const id = String(holding.quoteId || '').toLowerCase();
  if (id === 'bitcoin' || id === 'ethereum') return id;
  const symbol = String(holding.symbol || '').toUpperCase();
  if (symbol === 'BTC' || symbol === 'WBTC') return 'bitcoin';
  if (symbol === 'ETH' || symbol === 'WETH' || symbol === 'BETH') return 'ethereum';
  const name = String(holding.name || '').toLowerCase();
  if (name.includes('bitcoin')) return 'bitcoin';
  if (name.includes('ethereum') || name.includes('ether')) return 'ethereum';
  return null;
}

async function dollarsPerEuro(): Promise<number> {
  if (usdPerEur > 0 && Date.now() - fxAt < FX_MS) return usdPerEur;
  try {
    const response = await fetch('https://api.frankfurter.app/latest?from=EUR');
    const data = (await response.json()) as { rates?: { USD?: number } };
    if (data.rates?.USD && data.rates.USD > 0) {
      usdPerEur = data.rates.USD;
      fxAt = Date.now();
    }
  } catch {
    /* se reintenta en el siguiente pase */
  }
  return usdPerEur;
}

export async function limitAssets(): Promise<string[]> {
  const rows = await LimitOrder.find({ status: 'open' }).select('asset').lean();
  return [...new Set(rows.map((row) => row.asset))];
}

export async function listLimitOrders(userId: string) {
  await checkLimitOrders(userId);
  return LimitOrder.find({ userId }).sort({ createdAt: -1 }).limit(30).lean();
}

export interface LimitOrderDraft {
  asset: LimitAsset;
  spendEur: number;
  limitPrice: number;
  limitCurrency: LimitCurrency;
  holdingId: string;
}

/** Lo que pide el cuerpo, validado. Es también lo que identifica la orden para la clave de idempotencia. */
export function readLimitOrder(body: Record<string, unknown>): LimitOrderDraft {
  const asset = body.asset === 'bitcoin' || body.asset === 'ethereum' ? body.asset : null;
  if (!asset) throw new HttpError(400, 'La orden tiene que ser de Bitcoin o de Ethereum.');
  const spendEur = asMoney(body.spendEur, 'Lo que quieres meter');
  const limitPrice = asMoney(body.limitPrice, 'El precio límite');
  const limitCurrency: LimitCurrency = body.limitCurrency === 'USD' ? 'USD' : body.limitCurrency === 'EUR' ? 'EUR' : asset === 'bitcoin' ? 'USD' : 'EUR';
  const holdingId = asId(body.holdingId, 'El activo') as string;
  return { asset, spendEur, limitPrice, limitCurrency, holdingId };
}

const OPEN_ORDER_INDEX = 'open_order_account_unique';
/** Índice de 3.B sin la cuenta (D083). Se retira tras crear el nuevo: mientras convivan solo es más estricto. */
const LEGACY_OPEN_ORDER_INDEX = 'open_order_unique';
let legacyDropped: Promise<void> | null = null;

async function orderIndexes(): Promise<void> {
  await requireIndexes(LimitOrder, [OPEN_ORDER_INDEX]);
  if (!legacyDropped) {
    legacyDropped = (async () => {
      const indexes = await LimitOrder.collection.indexes();
      if (indexes.some((index) => index.name === LEGACY_OPEN_ORDER_INDEX)) await LimitOrder.collection.dropIndex(LEGACY_OPEN_ORDER_INDEX);
    })().catch((error) => {
      legacyDropped = null;
      throw error;
    });
  }
  await legacyDropped;
}
const ORDER_MOVEMENT_INDEX = 'limit_order_unique';

function openOrderClash(error: unknown): boolean {
  if (!isDuplicateKeyError(error)) return false;
  const text = `${(error as { message?: string })?.message || ''} ${JSON.stringify((error as { keyPattern?: unknown })?.keyPattern || {})}`;
  return text.includes(OPEN_ORDER_INDEX) || text.includes(LEGACY_OPEN_ORDER_INDEX) || text.includes('limitCurrency');
}

export async function createLimitOrder(userId: string, body: Record<string, unknown>) {
  return (await createLimitOrderOnce(userId, readLimitOrder(body), null)).body.order;
}

/**
 * Alta de una orden en espera (B018). Con clave, un reintento devuelve la misma orden sin crear otra.
 * La comprobación de «ya está en espera» sin clave sigue sin ser atómica (B019, pendiente).
 */
export async function createLimitOrderOnce(userId: string, draft: LimitOrderDraft, idem: IdempotencyRequest | null): Promise<Outcome<{ order: Record<string, unknown> }>> {
  await orderIndexes();
  try {
    return await placeOrder(userId, draft, idem);
  } catch (error) {
    // B019: dos altas iguales a la vez. El índice único deja pasar una; la otra recibe el aviso de siempre.
    if (openOrderClash(error)) throw new HttpError(409, 'Esa orden ya está en espera.');
    throw error;
  }
}

function placeOrder(userId: string, draft: LimitOrderDraft, idem: IdempotencyRequest | null): Promise<Outcome<{ order: Record<string, unknown> }>> {
  const { asset, spendEur, limitPrice, limitCurrency, holdingId } = draft;
  return idempotentTransaction(userId, idem, 201, async (session) => {
    const holding = await Holding.findOne({ _id: holdingId, userId, assetClass: 'crypto' }).session(session);
    if (!holding) throw new HttpError(404, 'Esa cripto no está en tus cuentas.');
    if (holdingAsset(holding) !== asset) throw new HttpError(400, `Esa posición no es ${NAMES[asset]}.`);
    const account = await Account.findOne({ _id: holding.accountId, userId, archived: { $ne: true } }).session(session);
    if (!account) throw new HttpError(404, 'La cuenta de esa cripto ya no está.');
    if (account.currency !== 'EUR' || holding.currency !== 'EUR') {
      throw new HttpError(400, 'La orden resta euros. La cuenta y la cripto tienen que estar en euros.');
    }
    const duplicate = await LimitOrder.findOne({ userId, accountId: account._id, asset, spendEur, limitPrice, limitCurrency, status: 'open' }).session(session);
    if (duplicate) throw new HttpError(409, 'Esa orden ya está en espera.');
    const [order] = await LimitOrder.create(
      [
        {
          userId,
          asset,
          spendEur,
          limitPrice,
          limitCurrency,
          accountId: account._id,
          holdingId: holding._id,
          status: 'open',
        },
      ],
      { session },
    );
    return { order: order.toObject() as Record<string, unknown> };
  });
}

export async function cancelLimitOrder(userId: string, id: string) {
  const order = await LimitOrder.findOneAndUpdate(
    { _id: asId(id, 'La orden'), userId, status: 'open' },
    { $set: { status: 'cancelled', cancelledAt: new Date() } },
    { new: true },
  );
  if (!order) {
    const existing = await LimitOrder.findOne({ _id: asId(id, 'La orden'), userId });
    if (!existing) throw new HttpError(404, 'Esa orden no está.');
    if (existing.status === 'filled') throw new HttpError(409, 'Esa orden ya se ejecutó y está en los movimientos.');
    // Cancelar dos veces es lo mismo que cancelar una: un reintento tras perder la respuesta no da error (B018).
    if (existing.status === 'cancelled') return existing.toObject();
    throw new HttpError(409, 'Esa orden ya no se puede cancelar.');
  }
  return order.toObject();
}

export type ExecutionResult = 'filled' | 'skipped';

/** Solo para pruebas: punto entre el movimiento y el cierre de la orden, dentro de la transacción. */
export interface ExecutionHooks {
  afterMovement?: (session: mongoose.ClientSession) => Promise<void>;
}

/**
 * Ejecuta una orden en espera (RF1). Todo en una transacción:
 *  1. la orden pasa de `open` a `filling` solo si sigue abierta (si otra ejecución o una cancelación llegó antes, nada);
 *  2. se apunta la compra en el libro con el id de la orden (`source: 'limit'`, `limitOrderId`, índice único):
 *     cada orden tiene su propio movimiento, aunque otra tenga el mismo activo, precio y descripción;
 *  3. la orden queda `filled` con su `movementId`.
 * Si algo falla, no queda nada: ni orden ejecutada sin movimiento ni movimiento sin orden. La orden sigue abierta.
 * Los avisos se envían después de confirmar, igual que antes.
 */
export async function executeLimitOrder(orderId: string, priceEur: number, quantity: number, hooks: ExecutionHooks = {}): Promise<ExecutionResult> {
  await requireIndexes(Movement, [ORDER_MOVEMENT_INDEX]);
  const order = await LimitOrder.findById(orderId).select('userId').lean();
  if (!order) return 'skipped';
  const userId = String(order.userId);
  const user = await User.findById(userId).select('timezone');
  const date = todayKey(user?.timezone || 'Europe/Madrid');
  const outcome = await idempotentTransaction(userId, null, 200, async (session) => {
    const claimed = await LimitOrder.findOneAndUpdate(
      { _id: orderId, userId, status: 'open' },
      { $set: { status: 'filling' } },
      { new: true, session },
    );
    if (!claimed) return null;
    const label = claimed.limitCurrency === 'USD'
      ? `${NAMES[claimed.asset as LimitAsset]} a ${amountFormat({ maximumFractionDigits: 3 }).format(claimed.limitPrice)} $`
      : `${NAMES[claimed.asset as LimitAsset]} a ${amountFormat({ maximumFractionDigits: 3 }).format(claimed.limitPrice)} €`;
    const saved = await insertMovement(
      session,
      userId,
      {
        type: 'buy',
        date,
        amount: claimed.spendEur,
        currency: 'EUR',
        category: 'Cripto',
        description: `Orden límite ${label}`,
        accountId: String(claimed.accountId),
        holdingId: String(claimed.holdingId),
        quantity,
        applyToBalances: true,
        confirmDuplicate: true,
      },
      { source: 'limit', limitOrderId: String(claimed._id) },
    );
    if (hooks.afterMovement) await hooks.afterMovement(session);
    const closed = await LimitOrder.updateOne(
      { _id: claimed._id, status: 'filling' },
      { $set: { status: 'filled', movementId: saved.id, filledAt: new Date(), fillPriceEur: priceEur, quantity } },
      { session },
    );
    if (closed.modifiedCount !== 1) throw new Error('La orden cambió durante la ejecución.');
    return { spendEur: claimed.spendEur, asset: claimed.asset as LimitAsset };
  });
  const filled = outcome.body;
  if (!filled) return 'skipped';
  try {
    await recordSnapshot(userId);
    await syncInvestPlans(userId);
    const body = `Han entrado ${eurosText(filled.spendEur)} en ${NAMES[filled.asset]}. Ya está en el saldo.`;
    await Notification.create({ userId, title: 'Orden límite ejecutada', body, direction: 'down', priceEur });
    try {
      await sendToUser(userId, { title: 'Orden límite ejecutada', body, tag: `limit-${orderId}` });
    } catch {
      /* el aviso en la app basta */
    }
  } catch (error) {
    // La compra ya está apuntada y la orden cerrada: lo que falte aquí no se repite como otra ejecución.
    console.error('orden límite (después de apuntar)', error instanceof Error ? error.message : error);
  }
  return 'filled';
}

/**
 * Deshacer una ejecución (decisión del propietario, 3.B → etapa 03). Balance no ejecuta órdenes reales: si la compra
 * apuntada no ocurrió, se deshace entera en una transacción: el movimiento sale del libro (saldo y pieza vuelven),
 * la orden queda `reverted` con la traza de lo deshecho y nunca se reactiva. Si después se vendió o movió lo
 * comprado y no se puede deshacer sin descuadrar, se rechaza con la explicación. Deshacer dos veces devuelve la orden.
 */
export async function undoLimitExecution(userId: string, id: string, idem: IdempotencyRequest | null): Promise<Outcome<{ order: Record<string, unknown> }>> {
  const orderId = asId(id, 'La orden') as string;
  const outcome = await idempotentTransaction(userId, idem, 200, async (session) => {
    const order = await LimitOrder.findOne({ _id: orderId, userId }).session(session);
    if (!order) throw new HttpError(404, 'Esa orden no está.');
    if (order.status === 'reverted') return { order: order.toObject() as Record<string, unknown> };
    if (order.status !== 'filled' || !order.movementId) throw new HttpError(409, 'Solo se puede deshacer una orden ya ejecutada.', 'not_filled');
    let removed;
    try {
      removed = await removeMovementInSession(session, userId, order.movementId, orderId);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'revert_blocked') {
        throw new HttpError(409, `No se puede deshacer: lo comprado ya se ha usado después (${error.message.replace(/\.$/, '')}). Deshaz antes esas operaciones.`, 'revert_blocked');
      }
      throw error;
    }
    const now = new Date();
    const closed = await LimitOrder.findOneAndUpdate(
      { _id: orderId, userId, status: 'filled' },
      { $set: { status: 'reverted', revertedAt: now, reversal: { ...removed, at: now.toISOString() } } },
      { new: true, session },
    );
    if (!closed) throw new Error('La orden cambió mientras se deshacía.');
    return { order: closed.toObject() as Record<string, unknown> };
  });
  if (!outcome.replayed) {
    await recordSnapshot(userId);
    await syncInvestPlans(userId);
  }
  return outcome;
}

async function fillOne(orderId: string, priceEur: number, quantity: number) {
  try {
    await executeLimitOrder(orderId, priceEur, quantity);
  } catch (error) {
    // La transacción se deshizo entera: la orden sigue abierta y se mira en el siguiente pase.
    console.error('orden límite', error instanceof Error ? error.message : error);
  }
}

/** Mira las órdenes en espera. Solo escribe en el saldo cuando el precio toca el límite. */
export async function checkLimitOrders(userId?: string) {
  // Ya no se devuelve a `open` ninguna orden en `filling`: con la ejecución atómica ese estado no llega a guardarse.
  // Una en `filling` solo puede venir del código anterior y no se sabe si apuntó su compra: se deja para revisarla
  // a mano (ver despliegue de 3.B) en lugar de arriesgar una segunda compra.
  const filter = userId ? { userId, status: 'open' } : { status: 'open' };
  const open = await LimitOrder.find(filter);
  if (!open.length) return;
  const assets = [...new Set(open.map((order) => order.asset))];
  const quotes = await Quote.find({ key: { $in: assets.map((asset) => `coingecko:${asset}`) } });
  const fx = await dollarsPerEuro();
  for (const order of open) {
    const quote = quotes.find((row) => row.externalId === order.asset);
    if (!quote || quote.priceEur == null || Date.now() - new Date(quote.fetchedAt).getTime() > FRESH_MS) continue;
    const fill = limitFill(
      { spendEur: order.spendEur, limitPrice: order.limitPrice, limitCurrency: order.limitCurrency as LimitCurrency },
      { priceEur: quote.priceEur, usdPerEur: fx },
    );
    if (!fill) continue;
    await fillOne(String(order._id), fill.priceEur, fill.quantity);
  }
}
