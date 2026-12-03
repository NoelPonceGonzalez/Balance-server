/**
 * MACROFASE 08 (R.1) — Formato de importes en los textos del servidor (avisos, avisos inteligentes, informes,
 * recordatorios, respuestas estructuradas). Mismo criterio que el cliente (M06.5.B, D167): separador de miles
 * desde las cuatro cifras (1.240,00 €). Solo cambia el texto: precisión, redondeo y cantidades no se tocan.
 * Formateadores creados una vez por combinación de opciones.
 */
const CACHE = new Map<string, Intl.NumberFormat>();

export function amountFormat(options: Intl.NumberFormatOptions = {}): Intl.NumberFormat {
  const key = JSON.stringify(options);
  let format = CACHE.get(key);
  if (!format) {
    format = new Intl.NumberFormat('es-ES', { ...options, useGrouping: 'always' as unknown as boolean });
    CACHE.set(key, format);
  }
  return format;
}

/** Entero con separador de miles (para «12.000 €» en textos redondeados). */
export const wholeText = (value: number) => amountFormat({ maximumFractionDigits: 0 }).format(value);
