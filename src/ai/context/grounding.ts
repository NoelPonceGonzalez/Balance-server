/**
 * MACROFASE 04 (B) — Selección de herramientas y comprobación de cifras.
 *
 * · `selectTools`: solo se envían al modelo las herramientas que encajan con la pregunta (menos tokens, menos
 *   superficie). Si nada encaja, todas: el modelo decide, pero siempre dentro de este catálogo cerrado.
 * · `ungroundedNumbers`: toda cifra de la respuesta debe salir de los resultados de las herramientas (o de la propia
 *   pregunta). La IA no es fuente de verdad: una cifra sin respaldo se señala al usuario.
 */
import { TOOL_NAMES } from './tools.js';
import type { ToolResult } from './types.js';

const ROUTES: [RegExp, string[]][] = [
  [/patrimonio|neto|tengo realmente|cu[aá]nto tengo|activos/i, ['net_worth']],
  [/disponible|liquidez|efectivo|reservad|colch[oó]n/i, ['liquidity']],
  [/gast|restaurante|categor|consumo/i, ['spending']],
  [/ingres|cobr|n[oó]mina|sueldo/i, ['income']],
  [/ahorr/i, ['savings']],
  [/presupuest/i, ['budgets']],
  [/objetiv|meta|emergencia/i, ['goals']],
  [/invertid|invers|cartera|exposici|empresa|posici|rentab|ganado|acci[oó]n|etf|cripto|concentra/i, ['portfolio', 'positions']],
  [/deud|hipoteca|pr[eé]stamo|amortiz|pasivo/i, ['debts']],
  [/pr[oó]xim|calendario|vencim|fijo|suscrip|recibo/i, ['upcoming']],
  [/compartid|viaje|grupo|me deben|debo a/i, ['shared']],
  [/fiscal|renta|hacienda|dividend|retenc/i, ['tax_status']],
  [/\bsi (ahorro|aumento|reduzco|amortizo|retiro|saco)|si .* (cae|baja)|simula|qu[eé] pasar[ií]a|escenario/i, ['simulate']],
  [/qu[eé] (datos )?(me )?falta|calidad|completo|actualiz/i, ['overview']],
];

export function selectTools(question: string): string[] {
  const picked = new Set<string>();
  for (const [pattern, tools] of ROUTES) if (pattern.test(question)) tools.forEach((tool) => picked.add(tool));
  if (!picked.size) return [...TOOL_NAMES];
  picked.add('overview');
  return TOOL_NAMES.filter((name) => picked.has(name));
}

/** Números que aparecen en un texto (formato español o inglés). Fechas y horas se quitan antes. */
export function numbersIn(text: string): { raw: string; values: number[] }[] {
  const clean = text
    .replace(/\b\d{4}-\d{2}(-\d{2})?\b/g, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');
  const out: { raw: string; values: number[] }[] = [];
  const pattern = /[-−]?\d{1,3}(?:[.  ]\d{3})+(?:,\d+)?|[-−]?\d+(?:[.,]\d+)?/g;
  for (const match of clean.matchAll(pattern)) {
    const raw = match[0];
    const sign = /^[-−]/.test(raw) ? -1 : 1;
    const body = raw.replace(/^[-−]/, '');
    const values = new Set<number>();
    // Español: punto o espacio de miles y coma decimal.
    values.add(sign * Number(body.replace(/[.  ]/g, '').replace(',', '.')));
    // Inglés: punto decimal (p. ej. «1.5»), salvo grupos de tres cifras, que en español son miles («75.000»).
    if (/^\d+\.(\d{1,2}|\d{4,})$/.test(body)) values.add(sign * Number(body));
    if (/^\d{1,3}(,\d{3})+$/.test(body)) values.add(sign * Number(body.replace(/,/g, '')));
    out.push({ raw, values: [...values].filter(Number.isFinite) });
  }
  return out;
}

function collect(value: unknown, into: number[]) {
  if (typeof value === 'number' && Number.isFinite(value)) into.push(value);
  else if (typeof value === 'string') numbersIn(value).forEach((item) => into.push(...item.values));
  else if (Array.isArray(value)) value.forEach((item) => collect(item, into));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collect(item, into));
}

/** ¿Coincide con una cifra conocida, tal cual o redondeada a 0, 1 o 2 decimales, con o sin signo? */
function matches(candidate: number, known: number[]): boolean {
  const abs = Math.abs(candidate);
  return known.some((value) => {
    const target = Math.abs(value);
    return [0, 1, 2].some((decimals) => {
      const factor = 10 ** decimals;
      return Math.abs(Math.round(target * factor) / factor - abs) < 0.005 || Math.abs(target - abs) < 0.005;
    }) || (abs >= 1000 && Math.abs(target - abs) / Math.max(1, target) < 0.0005);
  });
}

/**
 * Cifras de la respuesta que no salen de ningún resultado ni de la pregunta. Se toleran números pequeños de
 * redacción (0–12: «3 meses», «2 objetivos», ordinales) y los años.
 */
export function ungroundedNumbers(answer: string, results: ToolResult[], question = ''): string[] {
  return ungroundedAgainst(answer, results, question);
}

/** Igual, contra cualquier dato (p. ej. las cifras de un aviso inteligente). */
export function ungroundedAgainst(answer: string, data: unknown, question = ''): string[] {
  const known: number[] = [];
  collect(data, known);
  collect(question, known);
  const out: string[] = [];
  for (const item of numbersIn(answer)) {
    if (item.values.some((value) => Number.isInteger(value) && Math.abs(value) <= 12)) continue;
    if (item.values.some((value) => Number.isInteger(value) && value >= 1990 && value <= 2100)) continue;
    if (!item.values.some((value) => matches(value, known))) out.push(item.raw);
  }
  return [...new Set(out)];
}
