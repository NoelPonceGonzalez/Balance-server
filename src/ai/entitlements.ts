/**
 * MACROFASE 04 (A.6) — Capacidades por usuario. Prepara la distinción entre funciones básicas, avanzadas y premium de
 * inteligencia, cuotas, acceso experimental y límites personalizados, sin pagos ni Stripe: el plan se registra a mano
 * (o, fuera de producción, con AI_DEV_PLAN). Las finanzas tradicionales no dependen de nada de esto.
 */
import type { AiLimits } from './config.js';
import type { Feature } from './types.js';

export const CAPABILITIES = [
  /** Avisos inteligentes deterministas (sin modelo, sin coste). Básico. */
  'insights.deterministic',
  /** Análisis de cartera determinista (sin modelo). Básico. */
  'portfolio.deterministic',
  /** Asistente con modelo. */
  'ai.assistant',
  /** Enriquecer avisos inteligentes con un modelo. */
  'ai.smart-notices',
  /** Explicaciones de inversión con modelo. */
  'ai.investment',
  /** Descubrimiento de activos no poseídos (además exige consentimiento propio). */
  'ai.discovery',
  /** Funciones experimentales. */
  'ai.experimental',
] as const;
export type CapabilityKey = (typeof CAPABILITIES)[number];

export const PLANS = ['basic', 'intelligence-trial', 'intelligence', 'experimental'] as const;
export type PlanKey = (typeof PLANS)[number];

const BASIC: CapabilityKey[] = ['insights.deterministic', 'portfolio.deterministic'];
const AI: CapabilityKey[] = [...BASIC, 'ai.assistant', 'ai.smart-notices', 'ai.investment'];

export const PLAN_CAPABILITIES: Record<PlanKey, CapabilityKey[]> = {
  basic: BASIC,
  'intelligence-trial': AI,
  intelligence: AI,
  experimental: [...AI, 'ai.discovery', 'ai.experimental'],
};

/** Límites del plan sobre los globales (solo pueden bajar los del usuario; los globales siguen mandando). */
export const PLAN_LIMITS: Record<PlanKey, Partial<AiLimits>> = {
  basic: {},
  'intelligence-trial': { userDailyUsd: 0.05, userMonthlyUsd: 0.5, userDailyRuns: 25 },
  intelligence: {},
  experimental: {},
};

/** Funcionalidad del gateway → capacidad que exige. */
export const FEATURE_CAPABILITY: Record<Feature, CapabilityKey> = {
  assistant: 'ai.assistant',
  'smart-notice': 'ai.smart-notices',
  'investment-insight': 'ai.investment',
  summary: 'ai.assistant',
  classify: 'ai.experimental',
};

export interface EntitlementRecord {
  plan: PlanKey;
  /** Capacidades añadidas o quitadas a mano. */
  grant?: CapabilityKey[];
  revoke?: CapabilityKey[];
  /** Límites personalizados (USD / ejecuciones). */
  limits?: Partial<AiLimits>;
  /** Hasta cuándo vale (prueba). null = sin fecha. */
  until?: Date | null;
  /** MACROFASE 05 (J): suspendido = sin inteligencia con modelo (las funciones deterministas siguen). */
  status?: 'active' | 'suspended';
  /** Acceso experimental (además del plan). */
  experimental?: boolean;
  /** Modelos (claves del catálogo) que puede usar; vacío o ausente = los del catálogo habilitados. */
  allowedModels?: string[];
  /** Funcionalidades apagadas solo para este usuario. */
  disabledFeatures?: Feature[];
}

export interface Entitlement {
  plan: PlanKey;
  capabilities: CapabilityKey[];
  limits: AiLimits;
  source: 'default' | 'record' | 'dev';
  expired: boolean;
  status: 'active' | 'suspended';
  /** Fecha de caducidad (ISO) si la tiene y sigue vigente. */
  until: string | null;
  allowedModels: string[] | null;
  disabledFeatures: Feature[];
}

const MODEL_CAPABILITIES: CapabilityKey[] = ['ai.assistant', 'ai.smart-notices', 'ai.investment', 'ai.discovery', 'ai.experimental'];

export function resolveEntitlement(record: EntitlementRecord | null, base: AiLimits, now: Date, devPlan: string | null = null): Entitlement {
  const expired = Boolean(record?.until && record.until.getTime() < now.getTime());
  const devValid = devPlan && (PLANS as readonly string[]).includes(devPlan) ? (devPlan as PlanKey) : null;
  const plan: PlanKey = record && !expired ? record.plan : devValid ?? 'basic';
  const source: Entitlement['source'] = record && !expired ? 'record' : devValid ? 'dev' : 'default';
  const caps = new Set<CapabilityKey>(PLAN_CAPABILITIES[plan]);
  const live = record && !expired ? record : null;
  if (live) {
    for (const cap of live.grant || []) caps.add(cap);
    for (const cap of live.revoke || []) caps.delete(cap);
    if (live.experimental) caps.add('ai.experimental');
  }
  const status: Entitlement['status'] = live?.status === 'suspended' ? 'suspended' : 'active';
  if (status === 'suspended') for (const cap of MODEL_CAPABILITIES) caps.delete(cap);
  const custom = record && !expired ? record.limits || {} : {};
  const merged = { ...base, ...PLAN_LIMITS[plan], ...custom, featureDailyUsd: { ...base.featureDailyUsd, ...(custom.featureDailyUsd || {}) } } as AiLimits;
  // Lo del usuario nunca supera lo global.
  merged.globalDailyUsd = base.globalDailyUsd;
  merged.globalMonthlyUsd = base.globalMonthlyUsd;
  merged.concurrentGlobal = base.concurrentGlobal;
  merged.perRequestUsd = Math.min(merged.perRequestUsd, base.perRequestUsd);
  merged.maxOutputTokens = Math.min(merged.maxOutputTokens, base.maxOutputTokens);
  merged.maxInputTokens = Math.min(merged.maxInputTokens, base.maxInputTokens);
  return {
    plan, capabilities: [...caps], limits: merged, source, expired, status,
    until: live?.until ? new Date(live.until).toISOString() : null,
    allowedModels: live?.allowedModels?.length ? [...live.allowedModels] : null,
    disabledFeatures: [...(live?.disabledFeatures || [])],
  };
}

export const hasCapability = (entitlement: Entitlement, capability: CapabilityKey) => entitlement.capabilities.includes(capability);
