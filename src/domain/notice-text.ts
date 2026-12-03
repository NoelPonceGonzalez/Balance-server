/**
 * MACROFASE 03.5 (B) — Formato común de los textos de los avisos. Solo presentación: no decide cuándo se avisa, a quién
 * ni con qué frecuencia (eso es del motor, que no cambia).
 * Convención de Balance: título breve sin punto final; cuerpo en frases completas con su puntuación; importes en euros
 * con dos decimales, como en el resto de la app («100,50 €», «12.345,60 €»); porcentajes con un decimal y espacio («2,1 %»).
 */
import { amountFormat } from './money-text.js';
const EUROS = amountFormat({ style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const PERCENT = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** «100,50 €» (mismo formato es-ES que los demás avisos; espacio normal antes del símbolo). */
export function eurosText(value: number): string {
  return EUROS.format(Number.isFinite(value) ? value : 0).replace(/ | /g, ' ');
}

/** «2,1 %» (valor absoluto: el verbo del aviso dice si sube o baja). */
export function percentText(value: number): string {
  return `${PERCENT.format(Math.abs(Number.isFinite(value) ? value : 0))} %`;
}
