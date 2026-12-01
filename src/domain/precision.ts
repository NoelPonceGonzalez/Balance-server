/**
 * RF8 (3.H): política de precisión, en un solo sitio. Los valores son EXACTAMENTE los que ya usaba el código
 * repartido por dominio (0.005 €, 1e-8 unidades…): nombrarlos no cambia ningún cálculo. El detalle por dominio y el
 * plan de migración (sin ejecutar) están en docs/BALANCE_PRECISION_POLICY.md.
 */

/** Dinero en euros (saldos, importes, coste, resultados): 2 decimales. */
export const MONEY_DECIMALS = 2;
/** Cantidades de activo (cripto, acciones, fondos): 8 decimales (1 satoshi). */
export const QUANTITY_DECIMALS = 8;
/** Medio céntimo: por debajo, dos importes en euros se consideran el mismo. */
export const MONEY_TOLERANCE = 0.005;
/** Diferencia de cantidad que se considera ruido de coma flotante. */
export const QUANTITY_TOLERANCE = 1e-8;

/** Dos importes en euros son el mismo a efectos de saldo (diferencia menor que medio céntimo). */
export function sameMoney(a: number, b: number): boolean {
  return Math.abs(a - b) < MONEY_TOLERANCE;
}

/** `wanted` supera a `available` más allá del ruido de coma flotante (vender, pasar o quitar más de lo que hay). */
export function exceedsQuantity(wanted: number, available: number): boolean {
  return wanted - available > QUANTITY_TOLERANCE;
}

/** −0 → 0. Numéricamente iguales, pero −0 se muestra como «−0,00 €» y rompe comparaciones con Object.is. */
export function withoutNegativeZero(value: number): number {
  return value === 0 ? 0 : value;
}
