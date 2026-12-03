/**
 * MACROFASE 05 (J) — Lo que el usuario ve de su plan de inteligencia: capacidades, uso de su cupo en porcentaje,
 * cuándo se renueva y qué no tiene disponible y por qué. Sin precios comerciales ni costes internos (los dólares del
 * cupo no salen del servidor).
 */
import { MICRO } from './cost.js';
import type { Entitlement, CapabilityKey } from './entitlements.js';
import type { Feature } from './types.js';

const PLAN_LABEL: Record<string, string> = { basic: 'Básico', 'intelligence-trial': 'Prueba de Inteligencia', intelligence: 'Inteligencia', experimental: 'Experimental' };
const CAPABILITY_LABEL: Record<CapabilityKey, string> = {
  'insights.deterministic': 'Avisos y resúmenes sin IA',
  'portfolio.deterministic': 'Análisis de cartera sin IA',
  'ai.assistant': 'Asistente y resúmenes redactados con IA',
  'ai.smart-notices': 'Avisos redactados con IA',
  'ai.investment': 'Explicaciones de inversión con IA',
  'ai.discovery': 'Descubrimiento de activos',
  'ai.experimental': 'Funciones experimentales',
};
const FEATURE_LABEL: Record<Feature, string> = {
  assistant: 'Asistente', 'smart-notice': 'Avisos redactados con IA', 'investment-insight': 'Explicaciones de inversión', summary: 'Resúmenes con IA', classify: 'Categorías sugeridas con IA',
};
const REASON_TEXT: Record<string, string> = {
  disabled: 'La inteligencia está apagada ahora mismo.',
  not_configured: 'La inteligencia con modelo no está activada en Balance.',
  feature_disabled: 'Esta función está desactivada ahora mismo.',
  not_entitled: 'No está incluida en tu plan.',
};

export interface PlanView {
  plan: string;
  planLabel: string;
  status: 'active' | 'suspended';
  until: string | null;
  capabilities: { key: string; label: string }[];
  quota: { dayUsedPct: number; monthUsedPct: number; runsLeft: number; runsPerDay: number };
  renews: { day: string; month: string };
  unavailable: { feature: string; label: string; reason: string }[];
}

const pct = (used: number, limit: number) => (limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : 100);

export function planView(entitlement: Entitlement, used: { day: number; month: number; runs: number }, features: Record<string, { available: boolean; reason: string | null }>, now: Date): PlanView {
  const limits = entitlement.limits;
  const nextDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return {
    plan: entitlement.plan,
    planLabel: PLAN_LABEL[entitlement.plan] || entitlement.plan,
    status: entitlement.status ?? 'active',
    until: entitlement.until ?? null,
    capabilities: entitlement.capabilities.map((key) => ({ key, label: CAPABILITY_LABEL[key] || key })),
    quota: {
      dayUsedPct: pct(used.day, limits.userDailyUsd * MICRO),
      monthUsedPct: pct(used.month, limits.userMonthlyUsd * MICRO),
      runsLeft: Math.max(0, limits.userDailyRuns - used.runs),
      runsPerDay: limits.userDailyRuns,
    },
    renews: { day: nextDay.toISOString(), month: nextMonth.toISOString() },
    unavailable: Object.entries(features)
      .filter(([, value]) => !value.available)
      .map(([feature, value]) => ({ feature, label: FEATURE_LABEL[feature as Feature] || feature, reason: entitlement.status === 'suspended' ? 'Tu acceso a la inteligencia con modelo está en pausa.' : REASON_TEXT[value.reason || ''] || 'No disponible ahora.' })),
  };
}
