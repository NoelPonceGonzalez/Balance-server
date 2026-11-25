export type LimitAsset = 'bitcoin' | 'ethereum';
export type LimitCurrency = 'USD' | 'EUR';

export interface LimitTick {
  priceEur: number;
  /** Dólares por un euro. Hace falta cuando el límite está en dólares. */
  usdPerEur: number;
}

export interface LimitFill {
  priceEur: number;
  quantity: number;
}

function coins(spendEur: number, priceEur: number): number {
  return Math.round((spendEur / priceEur) * 1e8) / 1e8;
}

/**
 * Una orden límite de compra se ejecuta cuando el mercado cotiza en el límite o por debajo.
 * La moneda entra al precio del límite: es el precio de la orden, no el de una compra a mercado.
 */
export function limitFill(
  order: { spendEur: number; limitPrice: number; limitCurrency: LimitCurrency },
  market: LimitTick,
): LimitFill | null {
  if (!(order.spendEur > 0) || !(order.limitPrice > 0) || !(market.priceEur > 0)) return null;
  if (order.limitCurrency === 'EUR') {
    if (market.priceEur > order.limitPrice + 0.005) return null;
    return { priceEur: order.limitPrice, quantity: coins(order.spendEur, order.limitPrice) };
  }
  if (!(market.usdPerEur > 0)) return null;
  const marketUsd = market.priceEur * market.usdPerEur;
  if (marketUsd > order.limitPrice + 0.005) return null;
  const priceEur = order.limitPrice / market.usdPerEur;
  if (!(priceEur > 0)) return null;
  return { priceEur, quantity: coins(order.spendEur, priceEur) };
}
