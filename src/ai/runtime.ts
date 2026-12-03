/**
 * MACROFASE 04 — Montaje del gateway con las piezas reales (MongoDB, configuración del entorno, proveedores). Se crea
 * bajo demanda la primera vez que alguien usa la inteligencia: nada de esto se carga al arrancar Balance si no se usa.
 */
import mongoose from 'mongoose';
import { AiEntitlement, AiSettings } from '../models/AiAccess.js';
import { AiFlags } from '../models/AiAdmin.js';
import { loadCatalog } from './catalog.js';
import { readAiConfig, type AiConfig } from './config.js';
import { resolveEntitlement, type EntitlementRecord } from './entitlements.js';
import { commercialAiRecord } from '../services/commerce-ai.js';
import { AiGateway, type RuntimeFlags } from './gateway.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { MockProvider } from './providers/mock.js';
import { OpenAiProvider } from './providers/openai.js';
import { GeminiProvider } from './providers/gemini.js';
import type { ProviderId } from './types.js';
import { MongoBudgetLedger, MongoUsageSink, sweepReservations } from './store-mongo.js';

/** Versión del texto de consentimiento que acepta el usuario (si cambia, se vuelve a pedir). */
export const CONSENT_VERSION = '2026-12-02';

let gateway: AiGateway | null = null;
let config: AiConfig | null = null;
let sweeper: NodeJS.Timeout | null = null;

export function aiConfig(): AiConfig {
  if (!config) config = readAiConfig();
  return config;
}

export async function entitlementOf(userId: string) {
  const cfg = aiConfig();
  const record = mongoose.isValidObjectId(userId) ? await AiEntitlement.findOne({ userId }).lean() : null;
  // MACROFASE 08 (C/H): un ajuste manual de administración (AiEntitlement) manda, como hasta ahora. Sin él, el plan
  // de IA sale del acceso comercial (suscripción o concesión). Sin suscripción: básico, igual que antes.
  if (!record) {
    const commercial = await commercialAiRecord(userId);
    if (commercial) return resolveEntitlement(commercial, cfg.limits, new Date(), cfg.devPlan);
  }
  return resolveEntitlement(record ? (record as unknown as EntitlementRecord) : null, cfg.limits, new Date(), cfg.devPlan);
}

export async function consentOf(userId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(userId)) return false;
  const settings = await AiSettings.findOne({ userId }).select('consent').lean();
  return Boolean(settings?.consent?.granted && settings.consent.version === CONSENT_VERSION);
}

/** Proveedores externos que hoy recibirían datos (configurados y no deshabilitados): los que se enseñan al pedir permiso. */
export function activeProviders(cfg: AiConfig = aiConfig()): ProviderId[] {
  return (['anthropic', 'openai', 'gemini'] as const).filter((id) => Boolean(cfg.keys[id]) && !cfg.disabledProviders.includes(id));
}

/**
 * MACROFASE 05 (I.5): a qué proveedores dio permiso el usuario. Un permiso anterior a esta lista (M04, sin proveedores
 * reales configurados entonces) no cubre a ninguno: al activar uno, se vuelve a pedir.
 */
export async function consentedProvidersOf(userId: string): Promise<ProviderId[]> {
  if (!mongoose.isValidObjectId(userId)) return [];
  const settings = await AiSettings.findOne({ userId }).select('consent').lean();
  const consent = settings?.consent as { granted?: boolean; version?: string; providers?: string[] } | undefined;
  if (!consent?.granted || consent.version !== CONSENT_VERSION) return [];
  return (consent.providers || []).filter((id): id is ProviderId => ['anthropic', 'openai', 'gemini'].includes(id));
}

/** MACROFASE 05 (J): indicadores de administración en caliente (documento «global» de pat_ai_flags). */
export async function runtimeFlags(): Promise<RuntimeFlags> {
  const doc = await AiFlags.findOne({ key: 'global' }).lean();
  return {
    off: doc?.off === true,
    providers: (doc?.providers || []).filter((id): id is ProviderId => ['anthropic', 'openai', 'gemini', 'mock'].includes(id)),
    features: (doc?.features || []) as RuntimeFlags['features'],
  };
}

export function aiGateway(): AiGateway {
  if (gateway) return gateway;
  const cfg = aiConfig();
  const catalog = loadCatalog();
  if (catalog.problems.length) console.warn(`⚠️  Catálogo de IA: ${catalog.problems.join(' | ')}`);
  gateway = new AiGateway({
    config: cfg,
    models: catalog.models,
    providers: {
      mock: new MockProvider(cfg.demo),
      anthropic: new AnthropicProvider({ key: cfg.keys.anthropic, version: cfg.anthropicVersion, disabled: cfg.disabledProviders.includes('anthropic') }),
      openai: new OpenAiProvider({ key: cfg.keys.openai, disabled: cfg.disabledProviders.includes('openai') }),
      // MACROFASE 05 (I.2): adaptador listo; sus modelos siguen deshabilitados en el catálogo y sin clave no se llama.
      gemini: new GeminiProvider({ key: cfg.keys.gemini, disabled: cfg.disabledProviders.includes('gemini') }),
    },
    ledger: new MongoBudgetLedger(),
    usage: new MongoUsageSink(),
    entitlement: entitlementOf,
    consent: consentOf,
    consentedProviders: consentedProvidersOf,
    flags: runtimeFlags,
  });
  if (cfg.enabled && !sweeper) {
    sweeper = setInterval(() => { void sweepReservations().catch(() => undefined); }, 5 * 60_000);
    sweeper.unref?.();
  }
  return gateway;
}
