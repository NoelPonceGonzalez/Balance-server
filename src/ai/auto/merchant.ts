/**
 * MACROFASE 05 — Normalización de comercios y conceptos. Determinista: la misma descripción da siempre la misma
 * clave. Quita lo que cambia en cada cargo (referencias, números de tarjeta, fechas, importes) y las palabras de los
 * bancos («compra tarjeta», «recibo», «adeudo»…). No adivina el comercio real: si no queda nada útil, clave vacía.
 */

const NOISE = new Set([
  'compra', 'compras', 'tarjeta', 'tarj', 'pago', 'pagos', 'recibo', 'recibos', 'adeudo', 'cargo', 'domiciliacion', 'domiciliado',
  'transferencia', 'transf', 'trf', 'bizum', 'tpv', 'pos', 'contactless', 'apple', 'pay', 'google', 'en', 'de', 'del', 'la', 'el', 'los',
  'las', 'y', 'a', 'con', 'por', 'para', 'www', 'com', 'es', 'sl', 'slu', 'sa', 'sau', 'srl', 'ltd', 'inc', 'bv', 'gmbh', 'eur',
  'euros', 'ref', 'referencia', 'concepto', 'op', 'oper', 'operacion', 'num', 'nº', 'n', 'fecha', 'mes', 'cuota',
]);

const COMBINING = new RegExp('[\\u0300-\\u036f]', 'g');
const INVISIBLE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]', 'g');

export function normalizeText(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(COMBINING, '')
    .toLowerCase()
    .replace(INVISIBLE, ' ');
}

/** Clave estable del comercio/concepto (hasta 3 palabras significativas) o '' si no hay nada fiable. */
export function merchantKey(description: string): string {
  const words = normalizeText(description)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\*+\d+/g, ' ')
    .replace(/\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b/g, ' ')
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !/\d/.test(word) && !NOISE.has(word));
  const key = words.slice(0, 3).join(' ');
  return key.length >= 3 ? key : '';
}

/** Nombre presentable de la clave (primera letra en mayúscula). */
export function merchantLabel(key: string): string {
  return key ? key.replace(/\b\w/g, (letter) => letter.toUpperCase()) : 'Sin nombre';
}

/** ¿Dos claves hablan del mismo comercio? Igual, o una contiene la primera palabra significativa de la otra. */
export function sameMerchant(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const first = (key: string) => key.split(' ')[0];
  return first(a).length >= 4 && first(a) === first(b);
}
