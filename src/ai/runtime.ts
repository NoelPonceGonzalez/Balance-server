/**
 * MACROFASE 04 — Montaje del gateway con las piezas reales (MongoDB, configuración del entorno, proveedores). Se crea
 * bajo demanda la primera vez que alguien usa la inteligencia: nada de esto se carga al arrancar Balance si no se usa.
 */
import mongoose from 'mongoose';
import { AiEntitlement, AiSettings } from '../models/AiAccess.js';
import { loadCatalog } from './catalog.js';
import { readAiConfig, type AiConfig } from './config.js';
import { resolveEntitlement, type EntitlementRecord } from './entitlements.js';
import { AiGateway } from './gateway.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { MockProvider } from './providers/mock.js';
import { OpenAiProvider } from './providers/openai.js';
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
  return resolveEntitlement(record ? (record as unknown as EntitlementRecord) : null, cfg.limits, new Date(), cfg.devPlan);
}

export async function consentOf(userId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(userId)) return false;
  const settings = await AiSettings.findOne({ userId }).select('consent').lean();
  return Boolean(settings?.consent?.granted && settings.consent.version === CONSENT_VERSION);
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
      // Gemini: precios en el catálogo, adaptador pendiente (no hay proveedor que lo atienda).
    },
    ledger: new MongoBudgetLedger(),
    usage: new MongoUsageSink(),
    entitlement: entitlementOf,
    consent: consentOf,
  });
  if (cfg.enabled && !sweeper) {
    sweeper = setInterval(() => { void sweepReservations().catch(() => undefined); }, 5 * 60_000);
    sweeper.unref?.();
  }
  return gateway;
}
