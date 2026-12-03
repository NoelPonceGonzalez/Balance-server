/**
 * MACROFASE 04 (A.5/A.7) — Configuración del gateway leída del entorno. Todo apagado por defecto: sin `AI_ENABLED=true`
 * no se hace ninguna llamada, y sin claves solo existe el proveedor simulado (y solo si `AI_DEMO=true`).
 *
 * Variables (todas opcionales):
 *   AI_ENABLED=true                 interruptor general (kill switch: cualquier otro valor lo apaga todo)
 *   AI_DEMO=true                    permite el proveedor simulado (modo demostración, marcado como tal)
 *   AI_PROVIDERS_DISABLED=openai,…  apaga proveedores concretos
 *   AI_FEATURES_DISABLED=assistant,… apaga funcionalidades concretas
 *   AI_MODELS_ENABLED=claude-opus,… habilita modelos que vienen deshabilitados en el catálogo
 *   ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY   credenciales (solo servidor)
 *   AI_ANTHROPIC_VERSION            cabecera anthropic-version (por defecto 2026-10-21, la última documentada)
 *   AI_LIMITS='{"userDailyUsd":0.1,…}'  sustituye límites (ver DEFAULT_LIMITS)
 *   AI_TIMEOUT_MS                   tiempo máximo por llamada (por defecto 30000)
 *   AI_DEV_PLAN=intelligence        plan para todos los usuarios FUERA de producción (pruebas locales)
 *   AI_CATALOG_FILE=/ruta.json      catálogo de modelos y precios alternativo
 */
import type { Feature, ProviderId } from './types.js';
import { FEATURES } from './types.js';

export interface AiLimits {
  /** Máximo por petición (USD). */
  perRequestUsd: number;
  userDailyUsd: number;
  userMonthlyUsd: number;
  globalDailyUsd: number;
  globalMonthlyUsd: number;
  /** Por usuario y funcionalidad, al día (USD). */
  featureDailyUsd: Record<Feature, number>;
  /** Ejecuciones por usuario al día (cuota de uso, independiente del coste). */
  userDailyRuns: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  concurrentPerUser: number;
  concurrentGlobal: number;
  /** Rondas de herramientas por respuesta del asistente y llamadas totales a herramientas. */
  maxToolRounds: number;
  maxToolCalls: number;
}

export const DEFAULT_LIMITS: AiLimits = {
  perRequestUsd: 0.05,
  userDailyUsd: 0.1,
  userMonthlyUsd: 1,
  globalDailyUsd: 5,
  globalMonthlyUsd: 50,
  featureDailyUsd: { assistant: 0.08, 'smart-notice': 0.01, 'investment-insight': 0.03, summary: 0.02, classify: 0.01 },
  userDailyRuns: 60,
  maxInputTokens: 12_000,
  maxOutputTokens: 900,
  concurrentPerUser: 2,
  concurrentGlobal: 20,
  maxToolRounds: 3,
  maxToolCalls: 6,
};

export interface AiConfig {
  enabled: boolean;
  demo: boolean;
  production: boolean;
  disabledProviders: ProviderId[];
  disabledFeatures: Feature[];
  enabledModels: string[];
  keys: Partial<Record<Exclude<ProviderId, 'mock'>, string>>;
  anthropicVersion: string;
  limits: AiLimits;
  timeoutMs: number;
  devPlan: string | null;
}

const list = (value: string | undefined) => (value || '').split(',').map((item) => item.trim()).filter(Boolean);

function limitsFrom(raw: string | undefined): AiLimits {
  if (!raw) return DEFAULT_LIMITS;
  try {
    const parsed = JSON.parse(raw) as Partial<AiLimits>;
    const merged: AiLimits = { ...DEFAULT_LIMITS, ...parsed, featureDailyUsd: { ...DEFAULT_LIMITS.featureDailyUsd, ...(parsed.featureDailyUsd || {}) } };
    // Un límite que no sea un número positivo deja el de por defecto (nunca «sin límite»).
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof AiLimits)[]) {
      if (key === 'featureDailyUsd') continue;
      const value = merged[key] as number;
      if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) (merged as unknown as Record<string, number>)[key] = DEFAULT_LIMITS[key] as number;
    }
    for (const feature of FEATURES) {
      const value = merged.featureDailyUsd[feature];
      if (!(typeof value === 'number' && Number.isFinite(value) && value >= 0)) merged.featureDailyUsd[feature] = DEFAULT_LIMITS.featureDailyUsd[feature];
    }
    return merged;
  } catch {
    return DEFAULT_LIMITS;
  }
}

export function readAiConfig(env: Record<string, string | undefined> = process.env): AiConfig {
  const production = (env.NODE_ENV || 'development') === 'production';
  const key = (name: string) => env[name]?.trim() || undefined;
  return {
    enabled: env.AI_ENABLED === 'true',
    demo: env.AI_DEMO === 'true',
    production,
    disabledProviders: list(env.AI_PROVIDERS_DISABLED) as ProviderId[],
    disabledFeatures: list(env.AI_FEATURES_DISABLED).filter((item): item is Feature => (FEATURES as readonly string[]).includes(item)),
    enabledModels: list(env.AI_MODELS_ENABLED),
    keys: { anthropic: key('ANTHROPIC_API_KEY'), openai: key('OPENAI_API_KEY'), gemini: key('GEMINI_API_KEY') },
    anthropicVersion: env.AI_ANTHROPIC_VERSION?.trim() || '2026-10-21',
    limits: limitsFrom(env.AI_LIMITS),
    timeoutMs: Math.min(120_000, Math.max(2_000, Number(env.AI_TIMEOUT_MS) || 30_000)),
    // Nunca en producción: allí el plan sale del registro de cada usuario.
    devPlan: production ? null : env.AI_DEV_PLAN?.trim() || null,
  };
}

/** Lo que se puede enseñar de la configuración (sin claves). */
export function publicConfig(config: AiConfig) {
  return {
    enabled: config.enabled,
    demo: config.demo,
    providers: (['anthropic', 'openai', 'gemini'] as const).map((id) => ({ id, configured: Boolean(config.keys[id]), disabled: config.disabledProviders.includes(id) })),
    disabledFeatures: config.disabledFeatures,
  };
}
