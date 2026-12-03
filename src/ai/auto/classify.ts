/**
 * MACROFASE 05 (C) — Clasificación asistida de categorías. Orden de prioridad:
 *   1. Regla explícita del usuario.   2. Coincidencia determinista fiable (mismo concepto, siempre la misma categoría).
 *   3. Patrón personal (mayoría clara). 4. Diccionario general (solo con categorías que el usuario tiene).
 *   5. IA opcional (fuera de este módulo; solo si nada de lo anterior sirve y el usuario la tiene).
 * Solo sugiere la categoría visual. Nunca cambia el significado financiero (gasto, ingreso, traspaso, ajuste,
 * financiación, devolución, inversión, comisión): para esos tipos no hay sugerencia de categoría.
 */
import { categoryKey, type CategoryNode } from '../../domain/personal-finance.js';
import { merchantKey, normalizeText } from './merchant.js';

export type ClassifySource = 'rule' | 'exact' | 'personal' | 'general' | 'ai';

export interface ClassifyItem {
  description: string;
  amount?: number | null;
  /** Sentido del dinero: gasto o ingreso ordinario. Otros significados no reciben sugerencia. */
  direction: 'out' | 'in';
  /** Significado financiero (flowKind) si se conoce. */
  kind?: string | null;
}

export interface RuleRef {
  id: string;
  merchantKey: string;
  category: string;
  direction: 'out' | 'in' | 'any';
  amountMin?: number | null;
  amountMax?: number | null;
  active: boolean;
}

export interface Suggestion {
  category: string | null;
  source: ClassifySource | null;
  confidence: 'alta' | 'media' | 'baja' | null;
  reason: string;
  ruleId?: string;
  alternatives: string[];
}

/** Historial personal: por clave de concepto y sentido, cuántas veces se usó cada categoría. */
export type History = Map<string, Map<string, { label: string; count: number }>>;

/** Significados que nunca reciben una categoría sugerida (no son gasto ni ingreso ordinario). */
export const NO_SUGGESTION_KINDS = new Set(['transfer', 'contribution', 'withdrawal', 'investment_buy', 'investment_sell', 'dividend', 'interest', 'fee', 'debt_principal', 'debt_interest', 'balance_adjustment']);

const GENERAL: { words: string[]; category: string; direction: 'out' | 'in' }[] = [
  { words: ['mercadona', 'carrefour', 'lidl', 'aldi', 'eroski', 'alcampo', 'hipercor', 'consum', 'ahorramas', 'bonpreu', 'caprabo', 'supermercado'], category: 'Supermercado', direction: 'out' },
  { words: ['restaurante', 'bar', 'cafeteria', 'telepizza', 'mcdonalds', 'burger', 'kfc', 'glovo', 'just eat', 'deliveroo', 'uber eats', 'starbucks', 'foodoo'], category: 'Restaurantes', direction: 'out' },
  { words: ['renfe', 'metro', 'emt', 'tmb', 'cabify', 'uber', 'bolt', 'blablacar', 'alsa', 'bicing', 'taxi'], category: 'Transporte', direction: 'out' },
  { words: ['repsol', 'cepsa', 'galp', 'bp', 'shell', 'gasolinera', 'parking', 'peaje', 'itv', 'taller'], category: 'Vehículo', direction: 'out' },
  { words: ['netflix', 'spotify', 'hbo', 'disney', 'amazon prime', 'filmin', 'dazn', 'icloud', 'dropbox', 'youtube premium', 'patreon', 'chatgpt'], category: 'Suscripciones', direction: 'out' },
  { words: ['farmacia', 'clinica', 'hospital', 'dentista', 'optica', 'sanitas', 'adeslas', 'asisa', 'dkv'], category: 'Salud', direction: 'out' },
  { words: ['iberdrola', 'endesa', 'naturgy', 'holaluz', 'repsol luz', 'canal isabel', 'aguas', 'comunidad propietarios', 'alquiler', 'hipoteca', 'ibi'], category: 'Vivienda', direction: 'out' },
  { words: ['amazon', 'zara', 'primark', 'decathlon', 'ikea', 'el corte ingles', 'mediamarkt', 'pccomponentes', 'aliexpress', 'shein', 'fnac'], category: 'Compras', direction: 'out' },
  { words: ['ryanair', 'vueling', 'iberia', 'booking', 'airbnb', 'hotel', 'expedia', 'easyjet'], category: 'Viajes', direction: 'out' },
  { words: ['cine', 'teatro', 'entradas', 'ticketmaster', 'steam', 'playstation', 'nintendo', 'xbox'], category: 'Ocio', direction: 'out' },
  { words: ['udemy', 'coursera', 'academia', 'universidad', 'matricula', 'libreria'], category: 'Formación', direction: 'out' },
  { words: ['nomina', 'salario', 'sueldo', 'payroll'], category: 'Nómina', direction: 'in' },
];

function usableCategory(name: string, direction: 'out' | 'in', categories: CategoryNode[]): string | null {
  const key = categoryKey(name);
  const found = categories.find((item) => categoryKey(item.name) === key && !item.archived);
  if (!found) return null;
  if (found.kind === 'expense' && direction === 'in') return null;
  if (found.kind === 'income' && direction === 'out') return null;
  return found.name;
}

/** Construye el historial personal a partir de movimientos con categoría (no lee nada más). */
export function buildHistory(moves: { description?: string; category?: string; cls: string }[]): History {
  const history: History = new Map();
  for (const move of moves) {
    if (!move.category || (move.cls !== 'expense' && move.cls !== 'income')) continue;
    const key = merchantKey(move.description || '');
    if (!key) continue;
    const slot = `${move.cls === 'income' ? 'in' : 'out'}:${key}`;
    const row = history.get(slot) || new Map<string, { label: string; count: number }>();
    const ck = categoryKey(move.category);
    const item = row.get(ck) || { label: move.category, count: 0 };
    item.count += 1;
    row.set(ck, item);
    history.set(slot, row);
  }
  return history;
}

export function suggestCategory(item: ClassifyItem, rules: RuleRef[], history: History, categories: CategoryNode[]): Suggestion {
  const none = (reason: string): Suggestion => ({ category: null, source: null, confidence: null, reason, alternatives: [] });
  if (item.kind && NO_SUGGESTION_KINDS.has(item.kind)) return none('Este tipo de operación no lleva categoría de gasto o ingreso.');
  const key = merchantKey(item.description || '');
  if (!key) return none('El concepto no permite reconocer el comercio.');
  // 1. Reglas del usuario (la más específica: con rango de importe primero).
  const amount = item.amount == null ? null : Math.abs(item.amount);
  const rule = rules
    .filter((row) => row.active && row.merchantKey === key && (row.direction === 'any' || row.direction === item.direction))
    .filter((row) => amount == null || ((row.amountMin == null || amount >= row.amountMin) && (row.amountMax == null || amount <= row.amountMax)))
    .sort((a, b) => Number(b.amountMin != null || b.amountMax != null) - Number(a.amountMin != null || a.amountMax != null))[0];
  if (rule) {
    const category = usableCategory(rule.category, item.direction, categories);
    if (category) return { category, source: 'rule', confidence: 'alta', reason: 'Tu regla para este comercio.', ruleId: rule.id, alternatives: [] };
  }
  // 2 y 3. Historial personal.
  const seen = history.get(`${item.direction}:${key}`);
  if (seen && seen.size) {
    const ranked = [...seen.values()].sort((a, b) => b.count - a.count);
    const total = ranked.reduce((s, row) => s + row.count, 0);
    const top = ranked[0];
    const category = usableCategory(top.label, item.direction, categories);
    if (category && ranked.length === 1 && top.count >= 3) {
      return { category, source: 'exact', confidence: 'alta', reason: `Las ${top.count} veces anteriores lo pusiste en ${category}.`, alternatives: [] };
    }
    if (category && top.count >= 2 && top.count / total >= 0.7) {
      return { category, source: 'personal', confidence: 'media', reason: `${top.count} de ${total} veces lo pusiste en ${category}.`, alternatives: ranked.slice(1, 3).map((row) => row.label) };
    }
  }
  // 4. Diccionario general (solo si coincide una palabra completa y la categoría existe para el usuario).
  const text = ` ${normalizeText(item.description || '').replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ')} `;
  for (const entry of GENERAL) {
    if (entry.direction !== item.direction) continue;
    if (!entry.words.some((word) => text.includes(` ${word} `))) continue;
    const category = usableCategory(entry.category, item.direction, categories);
    if (category) return { category, source: 'general', confidence: 'baja', reason: 'Por el nombre del comercio (clasificación general).', alternatives: [] };
  }
  return none('Sin pista suficiente.');
}
