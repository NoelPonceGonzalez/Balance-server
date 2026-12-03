/**
 * MACROFASE 05 (L) — Economía de Balance (revisión del modelo de M04). Todo es cálculo con supuestos explícitos: los
 * precios de los modelos salen del catálogo (con fecha y fuente); el resto son HIPÓTESIS para decidir, no datos
 * medidos ni presupuestos contratados. No hay precios comerciales definitivos: solo umbrales de equilibrio.
 */
import { priceOn, tierRank, type ModelEntry } from './catalog.js';
import { costMicro, MICRO } from './cost.js';
import { ACTIONS, PROFILES, type CallShape } from './cost-scenarios.js';
import { route } from './router.js';
import type { TokenUsage } from './types.js';

/** Funciones con modelo y sus llamadas típicas (hipótesis de tokens; las de M04 se mantienen). */
export const AI_FEATURES: Record<'question' | 'explain' | 'notice' | 'summary' | 'classify', { label: string; calls: CallShape[] }> = {
  question: { label: 'Pregunta al asistente', calls: ACTIONS.question },
  explain: { label: 'Explicación de inversión', calls: ACTIONS.explain },
  notice: { label: 'Aviso redactado con IA', calls: ACTIONS.notice },
  summary: { label: 'Resumen de informe redactado con IA', calls: [{ task: 'summarize', feature: 'summary', input: 1_800, output: 220, sensitivity: 'personal-financial', structured: true }] },
  classify: { label: 'Categorías con IA (lote de importación)', calls: [{ task: 'classify', feature: 'classify', input: 1_400, output: 300, sensitivity: 'personal-financial', structured: true }] },
};
export type AiFeatureKey = keyof typeof AI_FEATURES;

/** Lo que funciona entero sin ningún modelo (coste variable de IA cero). */
export const NO_AI_FEATURES: string[] = [
  'Libro de movimientos, saldos, transferencias, deudas, presupuestos y objetivos',
  'Importación de extractos (CSV, Excel, PDF) con revisión',
  'Patrimonio neto, liquidez, inversiones (FIFO, XIRR, TWR), riesgo y concentración',
  'Informe fiscal para la Renta (PDF y Excel)',
  'Automatización: pagos recurrentes, suscripciones, patrones, anomalías y reglas de categoría',
  'Categoría sugerida por reglas e historial propio',
  'Informes semanal, mensual, anual, de cartera y personalizado; PDF, Excel y CSV',
  'Resúmenes deterministas y resúmenes periódicos',
  'Avisos tradicionales y avisos inteligentes sin redacción con IA',
  'Simulaciones (caída de mercado, amortizar, ahorrar más)',
  'Inteligencia › Resumen (las herramientas sin modelo)',
];

/** Parte fija de cada pregunta que se puede cachear (instrucciones + herramientas). Hipótesis. */
export const STATIC_PREFIX_TOKENS = 2_600;

export type ModelChoice = 'router' | 'router-cache' | 'advanced';

export interface FeatureCost {
  feature: AiFeatureKey;
  label: string;
  micro: number;
  models: string[];
}

function modelFor(call: CallShape, models: ModelEntry[], day: string, choice: ModelChoice): ModelEntry {
  if (choice === 'advanced') {
    const advanced = models.filter((m) => m.provider !== 'mock' && tierRank(m.tier) >= tierRank('advanced') && priceOn(m, day)).sort((a, b) => (priceOn(a, day)?.input ?? 0) - (priceOn(b, day)?.input ?? 0));
    if (advanced[0]) return advanced[0];
  }
  const decision = route(call.task, { models, usable: (m) => m.provider !== 'mock', day, sensitivity: call.sensitivity, stream: Boolean(call.stream), extraNeeds: call.structured ? ['structured'] : [] });
  if (decision.kind !== 'model') throw new Error(`Sin modelo para ${call.task}`);
  return decision.model;
}

/**
 * Coste de una acción. Con `router-cache`, en las acciones de varias llamadas con herramientas la primera escribe la
 * parte fija en caché (precio de escritura) y las siguientes la leen (precio de lectura).
 */
export function featureCosts(models: ModelEntry[], day: string, choice: ModelChoice = 'router'): FeatureCost[] {
  return (Object.keys(AI_FEATURES) as AiFeatureKey[]).map((feature) => {
    let micro = 0;
    const used: string[] = [];
    AI_FEATURES[feature].calls.forEach((call, index, all) => {
      const model = modelFor(call, models, day, choice);
      const price = priceOn(model, day);
      if (!price) throw new Error(`Sin precio para ${model.key}`);
      const cacheable = choice === 'router-cache' && all.length > 1 && price.cacheWrite != null && call.input > STATIC_PREFIX_TOKENS;
      const usage: TokenUsage = cacheable
        ? index === 0
          ? { input: call.input - STATIC_PREFIX_TOKENS, output: call.output, cacheRead: 0, cacheWrite: STATIC_PREFIX_TOKENS }
          : { input: call.input - STATIC_PREFIX_TOKENS, output: call.output, cacheRead: STATIC_PREFIX_TOKENS, cacheWrite: 0 }
        : { input: call.input, output: call.output, cacheRead: 0, cacheWrite: 0 };
      micro += costMicro(usage, price);
      used.push(model.key);
    });
    return { feature, label: AI_FEATURES[feature].label, micro, models: [...new Set(used)] };
  });
}

/** Uso al mes por perfil de las funciones nuevas (hipótesis; las de M04 vienen de PROFILES). */
const EXTRA_PER_MONTH: Record<string, { summary: number; classify: number }> = {
  light: { summary: 1, classify: 0 },
  habitual: { summary: 4, classify: 1 },
  intensive: { summary: 6, classify: 3 },
  abusive: { summary: 30, classify: 30 },
};

export const INTENSITIES: Record<'baja' | 'media' | 'alta', Record<'light' | 'habitual' | 'intensive', number>> = {
  baja: { light: 0.6, habitual: 0.35, intensive: 0.05 },
  media: { light: 0.35, habitual: 0.5, intensive: 0.15 },
  alta: { light: 0.15, habitual: 0.5, intensive: 0.35 },
};

/** Coste de IA al mes de un usuario de cada perfil (USD), sin topes. */
export function profileMonthlyUsd(costs: FeatureCost[]): Record<string, number> {
  const of = (key: AiFeatureKey) => (costs.find((row) => row.feature === key)?.micro ?? 0) / MICRO;
  return Object.fromEntries(PROFILES.map((profile) => {
    const extra = EXTRA_PER_MONTH[profile.key];
    const usd = profile.perMonth.question * of('question') + profile.perMonth.explain * of('explain') + profile.perMonth.notice * of('notice') + extra.summary * of('summary') + extra.classify * of('classify');
    return [profile.key, usd];
  }));
}

export interface GridRow {
  users: number;
  conversion: number;
  paying: number;
  intensity: keyof typeof INTENSITIES;
  model: ModelChoice;
  quotaUsd: number;
  /** Coste de IA al mes (USD), con el tope mensual por usuario de pago aplicado. Los gratuitos no usan modelos. */
  aiUsd: number;
  perPayingUsd: number;
}

export function scenarioGrid(models: ModelEntry[], day: string, options: { users?: number[]; conversions?: number[]; intensities?: (keyof typeof INTENSITIES)[]; choices?: ModelChoice[]; quotas?: number[] } = {}): GridRow[] {
  const rows: GridRow[] = [];
  const users = options.users ?? [100, 1_000, 10_000];
  const conversions = options.conversions ?? [0.02, 0.05, 0.1];
  const intensities = options.intensities ?? ['baja', 'media', 'alta'];
  const choices = options.choices ?? ['router', 'router-cache', 'advanced'];
  const quotas = options.quotas ?? [0.5, 1, 2];
  for (const choice of choices) {
    const perProfile = profileMonthlyUsd(featureCosts(models, day, choice));
    for (const quota of quotas) {
      for (const intensity of intensities) {
        const mix = INTENSITIES[intensity];
        const perPaying = (Object.keys(mix) as (keyof typeof mix)[]).reduce((sum, key) => sum + mix[key] * Math.min(quota, perProfile[key]), 0);
        for (const count of users) {
          for (const conversion of conversions) {
            const paying = Math.round(count * conversion);
            rows.push({ users: count, conversion, paying, intensity, model: choice, quotaUsd: quota, aiUsd: round(perPaying * paying), perPayingUsd: round(perPaying) });
          }
        }
      }
    }
  }
  return rows;
}

/**
 * Supuestos de costes no de IA. TODO hipótesis (sin contratar): sustituir por presupuestos reales antes de fijar
 * precios. Las cifras de proveedores de datos con precio público llevan su fuente en `sources`.
 */
export interface CostAssumptions {
  usdToEur: number;
  /** Infraestructura fija al mes (€): servidor, base de datos, copias, dominio y correo. */
  infraEur: { server: number; database: number; backups: number; domainEmail: number };
  /** Datos de mercado con licencia comercial (€/mes). */
  marketDataEur: { crypto: number; equities: number; fx: number };
  storageMbPerUser: number;
  storageEurPerGb: number;
  supportMinutesPerPaying: number;
  supportEurPerHour: number;
  paymentPct: number;
  paymentFixedEur: number;
  vatRate: number;
}

export const DEFAULT_ASSUMPTIONS: CostAssumptions = {
  usdToEur: 0.92,
  infraEur: { server: 25, database: 60, backups: 10, domainEmail: 5 },
  marketDataEur: { crypto: 32, equities: 100, fx: 0 },
  storageMbPerUser: 25,
  storageEurPerGb: 0.25,
  supportMinutesPerPaying: 5,
  supportEurPerHour: 30,
  paymentPct: 0.015,
  paymentFixedEur: 0.25,
  vatRate: 0.21,
};

export interface MonthlyBreakdown {
  users: number;
  paying: number;
  fixedEur: number;
  variableEur: { ai: number; storage: number; support: number };
  totalCostEur: number;
}

export function monthlyCosts(row: Pick<GridRow, 'users' | 'paying' | 'aiUsd'>, a: CostAssumptions = DEFAULT_ASSUMPTIONS): MonthlyBreakdown {
  const fixed = Object.values(a.infraEur).reduce((s, v) => s + v, 0) + Object.values(a.marketDataEur).reduce((s, v) => s + v, 0);
  const ai = row.aiUsd * a.usdToEur;
  const storage = (row.users * a.storageMbPerUser / 1024) * a.storageEurPerGb;
  const support = row.paying * (a.supportMinutesPerPaying / 60) * a.supportEurPerHour;
  return { users: row.users, paying: row.paying, fixedEur: round2(fixed), variableEur: { ai: round2(ai), storage: round2(storage), support: round2(support) }, totalCostEur: round2(fixed + ai + storage + support) };
}

/**
 * Precio mensual (IVA incluido) que haría falta cobrar a cada usuario de pago para cubrir todos los costes del mes.
 * Ingreso neto por usuario = P / (1 + IVA) − (P × comisión% + fija). Umbral, no una propuesta de precio.
 */
export function breakEvenPrice(costs: MonthlyBreakdown, a: CostAssumptions = DEFAULT_ASSUMPTIONS): number | null {
  if (costs.paying <= 0) return null;
  const perPaying = costs.totalCostEur / costs.paying + a.paymentFixedEur;
  const factor = 1 / (1 + a.vatRate) - a.paymentPct;
  return factor > 0 ? Math.ceil((perPaying / factor) * 100) / 100 : null;
}

/** Ingreso neto (sin IVA ni comisiones) de un usuario de pago a un precio dado (comprobación del umbral). */
export function netRevenue(priceWithVat: number, a: CostAssumptions = DEFAULT_ASSUMPTIONS): number {
  return priceWithVat / (1 + a.vatRate) - (priceWithVat * a.paymentPct + a.paymentFixedEur);
}

/** Planes hipotéticos (sin precio). Qué incluyen y qué coste variable de IA arrastran. */
export const HYPOTHETICAL_PLANS = [
  { key: 'basico', label: 'Básico', includes: 'Todo lo que funciona sin IA (ver NO_AI_FEATURES)', ai: false },
  { key: 'avanzado', label: 'Avanzado', includes: 'Básico + funciones deterministas avanzadas (informes periódicos, más histórico, exportaciones)', ai: false },
  { key: 'intelligence', label: 'Intelligence', includes: 'Avanzado + asistente, redacción con IA y explicaciones, con cupo mensual', ai: true },
] as const;

const round = (value: number) => Math.round(value * 10_000) / 10_000;
const round2 = (value: number) => Math.round(value * 100) / 100;
