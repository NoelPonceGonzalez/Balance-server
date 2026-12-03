/**
 * MACROFASE 04 (E) — Inteligencia de cartera determinista: composición, concentración, divisas, resultado,
 * riesgo histórico (si hay fotos diarias suficientes), escenarios hipotéticos y observaciones informativas.
 * Todo sale de los contratos existentes; lo que no se sabe (sector, región, emisor, correlaciones) se declara.
 */
import { untrusted } from '../redact.js';
import type { FinancialContext } from '../context/types.js';
import { soundsLikeAdvice } from './regulatory.js';
import { wholeText } from '../../domain/money-text.js';

export interface RiskHistory {
  /** Volatilidad anualizada (0,18 = 18 %) o null si no hay datos diarios suficientes. */
  volatility: number | null;
  maxDrawdown: number | null;
  twrAnnual: number | null;
  twrStatus: 'exact' | 'estimate' | 'insufficient';
  days: number;
}

export interface PortfolioAnalytics {
  asOf: string;
  value: number;
  valueComplete: boolean;
  positions: number;
  /** Índice de Herfindahl de pesos por posición (0–1) y número efectivo de posiciones (1/HHI). */
  hhi: number | null;
  effectiveN: number | null;
  top1: { name: string; share: number } | null;
  top5Share: number | null;
  byClass: { key: string; label: string; eur: number; share: number | null }[];
  byCurrency: { key: string; eur: number; share: number | null }[];
  nonEurShare: number | null;
  cryptoShare: number | null;
  unrealized: number | null;
  unrealizedPct: number | null;
  realized: number | null;
  dividends: number;
  withholding: number;
  costUnknown: number;
  risk: RiskHistory | null;
  shareOfNetWorth: number | null;
  unknowns: string[];
}

const r4 = (value: number) => Math.round(value * 10_000) / 10_000;
const r2 = (value: number) => Math.round(value * 100) / 100;

export function analyzePortfolio(snap: FinancialContext, risk: RiskHistory | null = null): PortfolioAnalytics {
  const inv = snap.investments;
  const open = inv.positions.filter((row) => row.quantity > 0);
  const valued = open.filter((row) => row.valueEur != null && row.valueEur > 0) as (typeof open[number] & { valueEur: number })[];
  const total = valued.reduce((sum, row) => sum + row.valueEur, 0);
  const shares = total > 0 ? valued.map((row) => row.valueEur / total) : [];
  const hhi = shares.length ? r4(shares.reduce((sum, share) => sum + share * share, 0)) : null;
  const sorted = [...valued].sort((a, b) => b.valueEur - a.valueEur);
  const nonEur = valued.filter((row) => row.currency !== 'EUR').reduce((sum, row) => sum + row.valueEur, 0);
  const crypto = valued.filter((row) => row.assetClass === 'crypto').reduce((sum, row) => sum + row.valueEur, 0);
  const net = snap.wealth.view.net.eur;
  const unknowns = inv.exposure.unknown.map((item) => `${item}: Balance no tiene este dato`);
  unknowns.push('Correlaciones entre activos: no se calculan');
  if (!inv.totals.valueComplete) unknowns.push('Alguna posición sin valor actual');
  const costUnknown = open.filter((row) => row.costEur == null).length;
  if (costUnknown) unknowns.push(`${costUnknown} posiciones sin coste conocido`);
  if (!risk || risk.volatility == null) unknowns.push('Volatilidad histórica: faltan fotos diarias suficientes');
  return {
    asOf: snap.meta.asOf,
    value: r2(total),
    valueComplete: inv.totals.valueComplete,
    positions: open.length,
    hhi,
    effectiveN: hhi ? Math.round((1 / hhi) * 10) / 10 : null,
    top1: sorted[0] && total > 0 ? { name: untrusted(sorted[0].name, 60), share: r4(sorted[0].valueEur / total) } : null,
    top5Share: total > 0 ? r4(sorted.slice(0, 5).reduce((sum, row) => sum + row.valueEur, 0) / total) : null,
    byClass: inv.exposure.byClass.rows.map((row) => ({ key: row.key, label: untrusted(row.label, 40), eur: r2(row.eur), share: row.share == null ? null : r4(row.share) })),
    byCurrency: inv.exposure.byCurrency.rows.map((row) => ({ key: untrusted(row.key, 8), eur: r2(row.eur), share: row.share == null ? null : r4(row.share) })),
    nonEurShare: total > 0 ? r4(nonEur / total) : null,
    cryptoShare: total > 0 ? r4(crypto / total) : null,
    unrealized: inv.totals.unrealizedEur,
    unrealizedPct: inv.totals.unrealizedPct,
    realized: inv.totals.realizedEur,
    dividends: inv.totals.dividendsEur,
    withholding: inv.totals.withholdingEur,
    costUnknown,
    risk,
    shareOfNetWorth: net != null && net > 0 && total > 0 ? r4(total / net) : null,
    unknowns,
  };
}

/* ───────────── Escenarios hipotéticos ───────────── */

export interface Scenario {
  key: string;
  label: string;
  /** Hipótesis aplicadas (por clase o moneda), en tanto por uno negativo. */
  shocks: Record<string, number>;
  impact: number;
  impactOfPortfolio: number | null;
  impactOfNetWorth: number | null;
  hypothetical: true;
}

/** Hipótesis fijas y declaradas: no son previsiones ni probabilidades; sirven para ver el tamaño del golpe. */
export const SCENARIOS: { key: string; label: string; byClass?: Record<string, number>; byForeignCurrency?: number; all?: number }[] = [
  { key: 'equity-20', label: 'Acciones y fondos −20 %', byClass: { stock: -0.2, etf: -0.2 } },
  { key: 'equity-35', label: 'Acciones y fondos −35 %', byClass: { stock: -0.35, etf: -0.35 } },
  { key: 'crypto-50', label: 'Criptomonedas −50 %', byClass: { crypto: -0.5 } },
  { key: 'fx-10', label: 'Monedas distintas del euro −10 % frente al euro', byForeignCurrency: -0.1 },
  { key: 'all-10', label: 'Toda la cartera −10 %', all: -0.1 },
];

export function scenarios(snap: FinancialContext): Scenario[] {
  const open = snap.investments.positions.filter((row) => row.quantity > 0 && row.valueEur != null && row.valueEur > 0) as { assetClass: string; currency: string; valueEur: number }[];
  const total = open.reduce((sum, row) => sum + row.valueEur, 0);
  const net = snap.wealth.view.net.eur;
  return SCENARIOS.map((def) => {
    let impact = 0;
    for (const row of open) {
      let shock = 0;
      if (def.all != null) shock = def.all;
      else if (def.byClass) shock = def.byClass[row.assetClass] ?? 0;
      else if (def.byForeignCurrency != null && row.currency !== 'EUR') shock = def.byForeignCurrency;
      impact += row.valueEur * shock;
    }
    impact = r2(impact);
    return {
      key: def.key,
      label: def.label,
      shocks: def.all != null ? { todo: def.all } : def.byClass ?? { 'no-EUR': def.byForeignCurrency ?? 0 },
      impact,
      impactOfPortfolio: total > 0 ? r4(impact / total) : null,
      impactOfNetWorth: net != null && net > 0 ? r4(impact / net) : null,
      hypothetical: true as const,
    };
  });
}

/* ───────────── Observaciones informativas ───────────── */

export interface Observation {
  id: string;
  kind: 'concentration' | 'currency' | 'crypto' | 'data-quality' | 'liquidity' | 'profile-gap';
  title: string;
  /** Hechos con sus cifras (sin verbos de acción). */
  facts: string[];
  /** Qué lo explica, en los datos. */
  factors: string[];
  /** Riesgos generales asociados (educativos, no personalizados). */
  risks: string[];
  /** Lo que falta para valorarlo mejor. */
  missing: string[];
  confidence: 'alta' | 'media' | 'baja';
  evidence: { area: string; asOf: string; quality: string }[];
}

export interface DeclaredProfile {
  horizonYears: number | null;
  risk: 'low' | 'medium' | 'high' | null;
  experience: 'none' | 'basic' | 'advanced' | null;
}

const pctText = (share: number) => `${(Math.round(share * 1000) / 10).toLocaleString('es-ES')} %`;
const eurText = (value: number) => `${wholeText(Math.round(value))} €`;

export function observations(snap: FinancialContext, analytics: PortfolioAnalytics, profile: DeclaredProfile | null): Observation[] {
  const out: Observation[] = [];
  const area = (name: string) => {
    const item = snap.index.find((row) => row.area === name);
    return { area: name, asOf: snap.meta.asOf, quality: item?.quality ?? 'unknown' };
  };
  const confidence = (base: 'alta' | 'media' | 'baja') => (analytics.valueComplete && analytics.costUnknown === 0 ? base : 'baja');
  if (analytics.top1 && analytics.positions >= 2 && (analytics.top1.share >= 0.4 || (analytics.effectiveN != null && analytics.effectiveN < 3))) {
    out.push({
      id: 'concentration', kind: 'concentration', title: 'Cartera concentrada',
      facts: [`${analytics.top1.name} pesa el ${pctText(analytics.top1.share)} del valor de tus posiciones.`, `Número efectivo de posiciones: ${analytics.effectiveN?.toLocaleString('es-ES')} (de ${analytics.positions}).`],
      factors: ['Peso calculado sobre el valor actual de cada posición con precio conocido.'],
      risks: ['Cuanto más peso tiene una sola posición, más depende el conjunto de lo que le pase a esa posición.'],
      missing: ['Sector, región y emisor de cada posición (un fondo puede estar diversificado por dentro).'],
      confidence: confidence('media'), evidence: [area('investments'), area('concentration')],
    });
  }
  if (analytics.nonEurShare != null && analytics.nonEurShare >= 0.4) {
    out.push({
      id: 'currency', kind: 'currency', title: 'Exposición a otras monedas',
      facts: [`El ${pctText(analytics.nonEurShare)} del valor de tus posiciones cotiza en monedas distintas del euro.`],
      factors: ['Moneda de cotización de cada posición registrada en Balance.'],
      risks: ['El tipo de cambio puede mover el valor en euros aunque el precio en su moneda no cambie.'],
      missing: ['Exposición real a divisas dentro de fondos y ETF (la moneda de cotización no siempre la refleja).'],
      confidence: confidence('media'), evidence: [area('investments')],
    });
  }
  if (analytics.cryptoShare != null && analytics.cryptoShare > 0) {
    const declaredLow = profile?.risk === 'low';
    if (analytics.cryptoShare >= 0.2 || declaredLow) {
      out.push({
        id: 'crypto', kind: declaredLow ? 'profile-gap' : 'crypto', title: declaredLow ? 'Criptomonedas y tu perfil declarado' : 'Peso de criptomonedas',
        facts: [`Las criptomonedas son el ${pctText(analytics.cryptoShare)} del valor de tus posiciones.`, ...(declaredLow ? ['En tu perfil indicaste una tolerancia al riesgo baja.'] : [])],
        factors: ['Clase de activo registrada en cada posición.'],
        risks: ['Las criptomonedas han tenido históricamente caídas muy fuertes en periodos cortos.'],
        missing: [],
        confidence: confidence('alta'), evidence: [area('investments')],
      });
    }
  }
  if (analytics.costUnknown > 0 || !analytics.valueComplete) {
    out.push({
      id: 'data-quality', kind: 'data-quality', title: 'Datos incompletos de la cartera',
      facts: [...(analytics.costUnknown ? [`${analytics.costUnknown} posiciones no tienen coste conocido: su resultado no se puede calcular.`] : []), ...(!analytics.valueComplete ? ['Alguna posición no tiene precio actual.'] : [])],
      factors: ['Operaciones registradas sin importe o sin tipo de cambio, o activos sin cotización.'],
      risks: ['El resultado y los pesos mostrados pueden no reflejar la cartera completa.'],
      missing: [],
      confidence: 'alta', evidence: [area('returns')],
    });
  }
  const emergency = snap.planning.emergency[0];
  const available = snap.wealth.view.liquidity.available.eur;
  if (emergency?.essentialMonthly && available != null && analytics.value > 0) {
    out.push({
      id: 'liquidity', kind: 'liquidity', title: 'Efectivo frente a gasto esencial',
      facts: [`Tienes ${eurText(available)} disponibles, unos ${(Math.round((available / emergency.essentialMonthly) * 10) / 10).toLocaleString('es-ES')} meses de gasto esencial, y ${eurText(analytics.value)} en posiciones de inversión.`],
      factors: ['Gasto esencial medio de tus categorías marcadas como esenciales.'],
      risks: ['Si un imprevisto se cubre con dinero de las inversiones, puede coincidir con un mal momento de mercado.'],
      missing: [],
      confidence: emergency.enoughData ? 'alta' : 'baja', evidence: [area('liquidity'), area('goals')],
    });
  }
  // Ninguna observación puede contener lenguaje de transacción.
  return out.filter((row) => ![row.title, ...row.facts, ...row.factors, ...row.risks].some((text) => soundsLikeAdvice(text)));
}
