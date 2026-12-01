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
import { createMovement } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import { syncInvestPlans } from './invest-watch.js';
import { sendToUser } from './push.js';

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

export async function createLimitOrder(userId: string, body: Record<string, unknown>) {
  return (await createLimitOrderOnce(userId, readLimitOrder(body), null)).body.order;
}

/**
 * Alta de una orden en espera (B018). Con clave, un reintento devuelve la misma orden sin crear otra.
 * La comprobación de «ya está en espera» sin clave sigue sin ser atómica (B019, pendiente).
 */
export async function createLimitOrderOnce(userId: string, draft: LimitOrderDraft, idem: IdempotencyRequest | null): Promise<Outcome<{ order: Record<string, unknown> }>> {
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
    const duplicate = await LimitOrder.findOne({ userId, asset, spendEur, limitPrice, limitCurrency, status: 'open' }).session(session);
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

async function fillOne(orderId: string, priceEur: number, quantity: number) {
  const claimed = await LimitOrder.findOneAndUpdate({ _id: orderId, status: 'open' }, { $set: { status: 'filling' } });
  if (!claimed) return;
  const userId = String(claimed.userId);
  try {
    const user = await User.findById(userId).select('timezone');
    const date = todayKey(user?.timezone || 'Europe/Madrid');
    const label = claimed.limitCurrency === 'USD'
      ? `${NAMES[claimed.asset as LimitAsset]} a ${claimed.limitPrice.toLocaleString('es-ES')} $`
      : `${NAMES[claimed.asset as LimitAsset]} a ${claimed.limitPrice.toLocaleString('es-ES')} €`;
    const description = `Orden límite ${label}`;
    const already = await Movement.findOne({ userId, type: 'buy', description, holdingId: claimed.holdingId });
    const movementId = already ? String(already._id) : (await createMovement(userId, {
      type: 'buy',
      date,
      amount: claimed.spendEur,
      currency: 'EUR',
      category: 'Cripto',
      description,
      accountId: String(claimed.accountId),
      holdingId: String(claimed.holdingId),
      quantity,
      applyToBalances: true,
      confirmDuplicate: true,
    })).id;
    await LimitOrder.updateOne(
      { _id: claimed._id, status: 'filling' },
      { $set: { status: 'filled', movementId, filledAt: new Date(), fillPriceEur: priceEur, quantity } },
    );
    await syncInvestPlans(userId);
    const body = `Han entrado ${claimed.spendEur.toLocaleString('es-ES')} € en ${NAMES[claimed.asset as LimitAsset]}. Ya está en el saldo.`;
    await Notification.create({ userId, title: 'Orden límite ejecutada', body, direction: 'down', priceEur });
    try {
      await sendToUser(userId, { title: 'Orden límite ejecutada', body, tag: `limit-${String(claimed._id)}` });
    } catch {
      /* el aviso en la app basta */
    }
  } catch (error) {
    await LimitOrder.updateOne({ _id: claimed._id, status: 'filling', movementId: '' }, { $set: { status: 'open' } });
    console.error('orden límite', error instanceof Error ? error.message : error);
  }
}

/** Mira las órdenes en espera. Solo escribe en el saldo cuando el precio toca el límite. */
export async function checkLimitOrders(userId?: string) {
  await LimitOrder.updateMany({ status: 'filling', movementId: '' }, { $set: { status: 'open' } });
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
