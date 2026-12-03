/**
 * MACROFASE 08 (C.1/C.3/C.4) — Acceso efectivo a cada funcionalidad. Puro.
 *
 * Separación de conceptos: el plan comercial (catálogo), la suscripción y su estado de facturación
 * (subscription.ts), las concesiones de administración, la funcionalidad global (estado y modo de cumplimiento) y
 * la IA (cuotas y presupuesto, que siguen en el gateway de M04/M05). Esta función los combina y devuelve el
 * veredicto; la ruta lo aplica. El cliente nunca decide: recibe la respuesta para mostrarla.
 *
 * Bajada de plan (C.4): solo deja de ejecutarse lo avanzado. Ver, corregir, exportar y borrar los datos propios
 * —incluidos informes ya generados— sigue igual; esas lecturas no pasan por aquí.
 */
import { CURRENT_CATALOG, FEATURES, planOf, type Access, type CatalogVersion, type FeatureRow, type Tier } from './catalog.js';
import type { EffectiveAccess } from './subscription.js';

export type EnforceMode = 'off' | 'on';

export interface FeatureVerdict {
  key: string;
  allowed: boolean;
  /** Incluido en el plan (aunque el modo de cumplimiento esté apagado y se permita igualmente). */
  included: boolean;
  access: Access;
  reason: 'included' | 'preview' | 'not-included' | 'disabled' | 'experimental' | 'unknown';
  /** Plan más barato que la incluye (para el aviso contextual). */
  upgradeTo: Tier | null;
}

const TIER_ORDER: Tier[] = ['free', 'plus', 'intelligence'];

export function featureRow(key: string, catalog: CatalogVersion = CURRENT_CATALOG): FeatureRow | null {
  return catalog.features.find((row) => row.key === key) ?? null;
}

/**
 * ¿Puede usar esta funcionalidad? Con el cumplimiento apagado (por defecto) se permite todo lo que existe, pero se
 * informa de si está incluida: así nada cambia para nadie hasta que el propietario lo decida.
 */
export function canUse(key: string, access: EffectiveAccess, mode: EnforceMode, catalog: CatalogVersion = CURRENT_CATALOG): FeatureVerdict {
  const row = featureRow(key, catalog);
  if (!row) return { key, allowed: false, included: false, access: { kind: 'not-included' }, reason: 'unknown', upgradeTo: null };
  const cell = row[access.tier];
  const upgradeTo = TIER_ORDER.find((tier) => row[tier].kind !== 'not-included') ?? null;
  if (row.status === 'disabled') return { key, allowed: false, included: false, access: cell, reason: 'disabled', upgradeTo: null };
  if (row.status === 'experimental' && cell.kind === 'not-included') return { key, allowed: false, included: false, access: cell, reason: 'experimental', upgradeTo: null };
  const included = cell.kind !== 'not-included';
  if (included) return { key, allowed: true, included, access: cell, reason: 'included', upgradeTo: null };
  if (row.enforcement !== 'server' || mode === 'off') return { key, allowed: true, included: false, access: cell, reason: 'preview', upgradeTo };
  return { key, allowed: false, included: false, access: cell, reason: 'not-included', upgradeTo };
}

/** Mapa completo para el cliente (presentación) y la administración. */
export function featureMap(access: EffectiveAccess, mode: EnforceMode, catalog: CatalogVersion = CURRENT_CATALOG): Record<string, FeatureVerdict> {
  return Object.fromEntries(catalog.features.map((row) => [row.key, canUse(row.key, access, mode, catalog)]));
}

/**
 * Plan de inteligencia (M04/M05) que corresponde al acceso comercial. Una única fuente: el gateway sigue aplicando
 * cuotas, presupuestos, concurrencia e interruptores; aquí solo se dice qué plan de IA le toca.
 */
export function aiPlanFor(access: EffectiveAccess): { plan: 'basic' | 'intelligence-trial' | 'intelligence'; until: string | null; limits: { userMonthlyUsd: number; userDailyUsd: number; userDailyRuns: number } | null } {
  if (access.tier !== 'intelligence') return { plan: 'basic', until: null, limits: null };
  const def = planOf('intelligence');
  const trial = access.status === 'trialing';
  // En prueba, la mitad del cupo: nadie consume IA de pago sin haber pagado nunca más de lo previsto.
  const factor = trial ? 0.5 : 1;
  return {
    plan: trial ? 'intelligence-trial' : 'intelligence',
    until: access.until,
    limits: { userMonthlyUsd: def.aiMonthlyUsd * factor, userDailyUsd: def.aiDailyUsd * factor, userDailyRuns: def.aiDailyRuns },
  };
}

/** Las claves de funcionalidad que existen (para validar lo que llega de fuera). */
export const FEATURE_KEYS = new Set(FEATURES.map((row) => row.key));
