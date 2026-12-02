/**
 * MACROFASE 04 (A.2) — Catálogo de modelos y precios. Los datos están aquí (CATALOG_DATA) y se pueden sustituir sin
 * tocar la lógica con un JSON en `AI_CATALOG_FILE` (mismo formato). Cada precio lleva moneda, fecha de vigencia, fuente
 * y fecha de comprobación; un modelo sin precio vigente no se usa para llamadas de pago (gateway: `cost_unknown`).
 *
 * Precios comprobados el 2026-12-02 en las páginas oficiales:
 *   Anthropic  https://platform.claude.com/docs/en/about-claude/pricing
 *   OpenAI     https://developers.openai.com/api/docs/pricing (Standard, contexto corto)
 *   Google     https://ai.google.dev/gemini-api/docs/pricing (redirige a aistudio.google.com/docs/pricing; Standard)
 * Las ventanas de contexto no se han verificado en esta revisión: `contextWindow` queda en null y lo que manda es
 * nuestro propio tope (`maxInputTokens`), mucho menor.
 */
import fs from 'fs';
import type { Capability, ProviderId, Tier } from './types.js';

export interface PriceEntry {
  /** Primer día (AAAA-MM-DD) en que rige este precio. */
  from: string;
  /** Por millón de tokens. */
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  currency: 'USD';
  source: string;
  checkedAt: string;
  note?: string;
}

export interface ModelEntry {
  /** Identificador interno estable en Balance. */
  key: string;
  provider: ProviderId;
  /** Identificador del modelo en la API del proveedor. */
  apiModel: string;
  label: string;
  tier: Tier;
  capabilities: Capability[];
  /** Ventana de contexto oficial (tokens). null = no verificada. */
  contextWindow: number | null;
  /** Tope propio de entrada por petición (tokens estimados). */
  maxInputTokens: number;
  /** Tope propio de salida por petición. */
  maxOutputTokens: number;
  input: string[];
  output: string[];
  /** Latencia relativa para desempatar (1 rápido … 3 lento). */
  latency: 1 | 2 | 3;
  /** El proveedor no usa los datos de la API para entrenar por defecto (condición para datos personales). */
  noTraining: boolean;
  status: 'enabled' | 'disabled';
  prices: PriceEntry[];
}

const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing';
const OPENAI = 'https://developers.openai.com/api/docs/pricing';
const GOOGLE = 'https://ai.google.dev/gemini-api/docs/pricing';
const CHECKED = '2026-12-02';

export const CATALOG_DATA: ModelEntry[] = [
  {
    key: 'balance-demo', provider: 'mock', apiModel: 'balance-demo-1', label: 'Simulado (demostración)', tier: 'advanced',
    capabilities: ['text', 'structured', 'streaming', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_200,
    input: ['text'], output: ['text'], latency: 1, noTraining: true, status: 'enabled',
    prices: [{ from: '2026-01-01', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, currency: 'USD', source: 'interno', checkedAt: CHECKED, note: 'Sin coste: no sale del servidor.' }],
  },
  {
    key: 'claude-haiku', provider: 'anthropic', apiModel: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', tier: 'economy',
    capabilities: ['text', 'structured', 'streaming', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 800,
    input: ['text'], output: ['text'], latency: 1, noTraining: true, status: 'enabled',
    prices: [{ from: CHECKED, input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, currency: 'USD', source: ANTHROPIC, checkedAt: CHECKED, note: 'Peticiones de hasta 100.000 tokens (por encima: 0,50 / 2,50). Nuestro tope de entrada está muy por debajo.' }],
  },
  {
    key: 'claude-sonnet', provider: 'anthropic', apiModel: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', tier: 'standard',
    capabilities: ['text', 'structured', 'streaming', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_200,
    input: ['text'], output: ['text'], latency: 2, noTraining: true, status: 'enabled',
    prices: [{ from: CHECKED, input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, currency: 'USD', source: ANTHROPIC, checkedAt: CHECKED }],
  },
  {
    key: 'claude-opus', provider: 'anthropic', apiModel: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: 'advanced',
    capabilities: ['text', 'structured', 'streaming', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_500,
    input: ['text'], output: ['text'], latency: 3, noTraining: true, status: 'disabled',
    prices: [{ from: CHECKED, input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, currency: 'USD', source: ANTHROPIC, checkedAt: CHECKED, note: 'Deshabilitado por defecto: solo para análisis complejo cuando se autorice.' }],
  },
  {
    key: 'gpt-sol', provider: 'openai', apiModel: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', tier: 'standard',
    capabilities: ['text', 'structured', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_200,
    input: ['text'], output: ['text'], latency: 2, noTraining: true, status: 'enabled',
    prices: [{ from: CHECKED, input: 2, output: 10, cacheRead: 0.1, cacheWrite: null, currency: 'USD', source: OPENAI, checkedAt: CHECKED, note: 'Standard, contexto corto. Adaptador sin streaming en esta versión.' }],
  },
  {
    key: 'gpt-astra', provider: 'openai', apiModel: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', tier: 'advanced',
    capabilities: ['text', 'structured', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_500,
    input: ['text'], output: ['text'], latency: 3, noTraining: true, status: 'disabled',
    prices: [{ from: CHECKED, input: 8, output: 40, cacheRead: 0.4, cacheWrite: null, currency: 'USD', source: OPENAI, checkedAt: CHECKED }],
  },
  {
    key: 'gemini-flash-lite', provider: 'gemini', apiModel: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', tier: 'economy',
    capabilities: ['text', 'structured', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 800,
    input: ['text'], output: ['text'], latency: 1, noTraining: true, status: 'disabled',
    prices: [{ from: CHECKED, input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: null, currency: 'USD', source: GOOGLE, checkedAt: CHECKED, note: 'Nivel de pago (el gratuito usa los datos para mejorar productos: no apto para datos personales). Adaptador pendiente.' }],
  },
  {
    key: 'gemini-flash', provider: 'gemini', apiModel: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'standard',
    capabilities: ['text', 'structured', 'tools'], contextWindow: null, maxInputTokens: 24_000, maxOutputTokens: 1_200,
    input: ['text'], output: ['text'], latency: 1, noTraining: true, status: 'disabled',
    prices: [
      { from: CHECKED, input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: null, currency: 'USD', source: GOOGLE, checkedAt: CHECKED, note: 'Precio vigente hasta el 2026-12-31.' },
      { from: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: null, currency: 'USD', source: GOOGLE, checkedAt: CHECKED },
    ],
  },
];

const PROVIDERS: ProviderId[] = ['mock', 'anthropic', 'openai', 'gemini'];
const TIERS: Tier[] = ['economy', 'standard', 'advanced'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Comprueba un catálogo (el propio o el de AI_CATALOG_FILE). Devuelve los problemas; vacío si es válido. */
export function catalogProblems(entries: unknown): string[] {
  if (!Array.isArray(entries)) return ['El catálogo no es una lista.'];
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const [index, raw] of entries.entries()) {
    const entry = raw as Partial<ModelEntry>;
    const at = `Modelo ${index + 1} (${entry?.key ?? '?'})`;
    if (!entry || typeof entry.key !== 'string' || !entry.key) { problems.push(`${at}: falta la clave.`); continue; }
    if (keys.has(entry.key)) problems.push(`${at}: clave repetida.`);
    keys.add(entry.key);
    if (!PROVIDERS.includes(entry.provider as ProviderId)) problems.push(`${at}: proveedor desconocido.`);
    if (!TIERS.includes(entry.tier as Tier)) problems.push(`${at}: escalón desconocido.`);
    if (typeof entry.apiModel !== 'string' || !entry.apiModel) problems.push(`${at}: falta el modelo de la API.`);
    if (!(Number(entry.maxInputTokens) > 0) || !(Number(entry.maxOutputTokens) > 0)) problems.push(`${at}: topes de tokens no válidos.`);
    if (!Array.isArray(entry.prices)) { problems.push(`${at}: faltan los precios.`); continue; }
    for (const price of entry.prices) {
      if (!DAY.test(String(price?.from)) || !DAY.test(String(price?.checkedAt))) problems.push(`${at}: precio sin fecha de vigencia o de comprobación.`);
      if (price?.currency !== 'USD') problems.push(`${at}: moneda de precio no admitida.`);
      if (!(Number(price?.input) >= 0) || !(Number(price?.output) >= 0)) problems.push(`${at}: precio no válido.`);
      if (typeof price?.source !== 'string' || !price.source) problems.push(`${at}: precio sin fuente.`);
    }
  }
  return problems;
}

/** Catálogo efectivo: el de AI_CATALOG_FILE si existe y es válido; si no, el incluido. */
export function loadCatalog(file = process.env.AI_CATALOG_FILE?.trim()): { models: ModelEntry[]; source: string; problems: string[] } {
  if (!file) return { models: CATALOG_DATA, source: 'incluido', problems: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const problems = catalogProblems(parsed);
    if (problems.length) return { models: CATALOG_DATA, source: 'incluido (el fichero tiene errores)', problems };
    return { models: parsed as ModelEntry[], source: file, problems: [] };
  } catch (error) {
    return { models: CATALOG_DATA, source: 'incluido (no se pudo leer el fichero)', problems: [String((error as Error).message)] };
  }
}

/** Precio vigente en `day`. null si no hay ninguno (coste desconocido). */
export function priceOn(model: ModelEntry, day: string): PriceEntry | null {
  const valid = model.prices.filter((price) => price.from <= day).sort((a, b) => (a.from < b.from ? 1 : -1));
  return valid[0] ?? null;
}

export const tierRank = (tier: Tier) => TIERS.indexOf(tier);
