/**
 * MACROFASE 06 (N): inventario de proveedores de datos de mercado y arquitectura para sustituirlos.
 *
 * - `MARKET_PROVIDERS` describe cada fuente que usa el servidor (hosts, datos, condiciones comprobadas en fuentes
 *   oficiales y riesgo). La prueba providers.test.ts falla si el código llama a un host que no esté aquí.
 * - `QuoteSource`/`FxSource`: contratos para escribir un adaptador nuevo sin tocar el motor de precios ni los avisos.
 *   Sustituir una fuente exige comparar sus cifras con la actual en pruebas antes de cambiarla (no se ha cambiado
 *   ninguna en M06: alteraría históricos o avisos).
 * - Modo comercial (BALANCE_COMMERCIAL_MODE=on): el servidor no arranca si alguna fuente en uso no tiene la
 *   licencia comercial confirmada por el propietario (DATA_LICENSES_CONFIRMED=id,id). Desactivado por defecto:
 *   el uso privado actual no cambia. Es una barrera para no lanzar por error con fuentes de uso personal (B045).
 */
import type { Env } from '../config/env-check.js';

export type Commercial = 'permitido' | 'solo-pago' | 'no-permitido' | 'sin-condiciones' | 'requiere-acuerdo';

export type MarketProvider = {
  id: string;
  hosts: string[];
  data: string;
  usedFor: string;
  commercial: Commercial;
  terms: string;
  attribution: string;
  risk: 'bajo' | 'medio' | 'alto';
  /** Clave del propio usuario (no de Balance): su uso es del usuario con su cuenta. */
  userKey?: boolean;
};

export const MARKET_PROVIDERS: MarketProvider[] = [
  { id: 'coingecko', hosts: ['api.coingecko.com'], data: 'precios, búsqueda y gráficas de criptomonedas', usedFor: 'cartera, mercado, avisos', commercial: 'solo-pago', terms: 'La licencia comercial solo figura en planes de pago (Basic 35 $/mes en M05); el plan Demo exige atribución.', attribution: 'obligatoria en el plan gratuito', risk: 'medio' },
  { id: 'yahoo', hosts: ['query1.finance.yahoo.com'], data: 'cotizaciones y búsqueda de acciones y ETF', usedFor: 'cartera, mercado, avisos', commercial: 'no-permitido', terms: 'Las condiciones de Yahoo prohíben la recogida automatizada y el uso comercial de sus APIs sin permiso escrito.', attribution: '—', risk: 'alto' },
  { id: 'frankfurter', hosts: ['api.frankfurter.app'], data: 'tipos de cambio', usedFor: 'conversión de divisas, órdenes, mercado', commercial: 'permitido', terms: 'Uso comercial permitido, también en productos de pago; caché permitida. El host oficial documentado es api.frankfurter.dev (tipos combinados de varios proveedores): cambiar de host exige comparar cifras (B044).', attribution: 'no obligatoria (recomendada)', risk: 'bajo' },
  { id: 'nasdaq', hosts: ['api.nasdaq.com'], data: 'calendario de salidas a bolsa', usedFor: 'avisos de eventos de activos', commercial: 'requiere-acuerdo', terms: 'Sin condiciones de API pública revisadas; los datos de Nasdaq se licencian para uso comercial.', attribution: '—', risk: 'medio' },
  { id: 'csfloat', hosts: ['csfloat.com', 'csfloat.pics'], data: 'anuncios, historial y esquema de skins', usedFor: 'vigilancias de skins', commercial: 'sin-condiciones', terms: 'La documentación no publica condiciones de uso comercial. Se usa con la clave del propio usuario.', attribution: '—', risk: 'medio', userKey: true },
  { id: 'skinport', hosts: ['skinport.com'], data: 'anuncios en directo de skins', usedFor: 'vigilancias de skins', commercial: 'sin-condiciones', terms: 'La documentación no publica condiciones de uso comercial.', attribution: '—', risk: 'medio' },
  { id: 'steam-cdn', hosts: ['community.cloudflare.steamstatic.com'], data: 'imágenes de objetos', usedFor: 'presentación de skins', commercial: 'sin-condiciones', terms: 'Imágenes de Valve; sin licencia de redistribución revisada.', attribution: '—', risk: 'medio' },
];

/** Hosts de proveedores de IA (desactivados por defecto; su inventario está en ai/catalog y BALANCE_M04/M05). */
export const AI_HOSTS = ['api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com'];

export function providerOfHost(host: string): MarketProvider | undefined {
  return MARKET_PROVIDERS.find((p) => p.hosts.includes(host));
}

/** Contrato de un adaptador de cotizaciones. Los existentes (CoinGecko, Yahoo) viven en services/market.ts. */
export interface QuoteSource {
  id: string;
  quote(externalIds: string[], signal: AbortSignal): Promise<{ externalId: string; nativePrice: number; nativeCurrency: string; changePct: number | null; fetchedAt: Date }[]>;
}

/** Contrato de un adaptador de tipos de cambio (base EUR). */
export interface FxSource {
  id: string;
  rates(day: string | 'latest', signal: AbortSignal): Promise<{ date: string; rates: Record<string, number> } | null>;
}

/** Diferencia relativa máxima entre dos fuentes para el mismo dato; base para decidir una sustitución. */
export function maxRelativeDiff(a: Record<string, number>, b: Record<string, number>): { key: string; diff: number } | null {
  let worst: { key: string; diff: number } | null = null;
  for (const key of Object.keys(a)) {
    if (!(key in b) || !a[key]) continue;
    const diff = Math.abs(a[key] - b[key]) / Math.abs(a[key]);
    if (!worst || diff > worst.diff) worst = { key, diff };
  }
  return worst;
}

export type CommercialCheck = { enabled: boolean; blocking: { id: string; reason: string }[] };

export function commercialCheck(env: Env, inUse: string[] = MARKET_PROVIDERS.map((p) => p.id)): CommercialCheck {
  const enabled = ['on', 'true', '1'].includes((env.BALANCE_COMMERCIAL_MODE || '').trim().toLowerCase());
  if (!enabled) return { enabled, blocking: [] };
  const confirmed = new Set((env.DATA_LICENSES_CONFIRMED || '').split(',').map((s) => s.trim()).filter(Boolean));
  const blocking = MARKET_PROVIDERS.filter((p) => inUse.includes(p.id) && p.commercial !== 'permitido' && !p.userKey && !confirmed.has(p.id)).map((p) => ({ id: p.id, reason: p.terms }));
  return { enabled, blocking };
}
