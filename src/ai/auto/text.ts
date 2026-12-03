/**
 * MACROFASE 05 — Formato de cifras y fechas en los textos de la automatización (sugerencias, avisos, evidencias):
 * euros al estilo español (punto de miles siempre, coma decimal) y fechas dd/mm/aaaa. Solo presentación.
 */
export function eurText(value: number): string {
  const abs = Math.abs(value);
  const rounded = abs >= 100 ? Math.round(abs) : Math.round(abs * 100) / 100;
  const decimals = Number.isInteger(rounded) ? 0 : 2;
  const [int, frac] = rounded.toFixed(decimals).split('.');
  return `${value < 0 ? '−' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}${frac ? `,${frac}` : ''} €`;
}

export function dayText(iso: string): string {
  const d = String(iso).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : d;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
