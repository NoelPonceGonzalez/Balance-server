/**
 * MACROFASE 08 (P) — Barreras de lanzamiento comercial. Puro (env.ts / index.ts lo llaman con process.env).
 *
 *   BILLING_MODE=off|sandbox|live   off por defecto: no hay cobros ni checkout. sandbox: proveedor simulado, solo
 *                                   fuera de producción, sin dinero real y siempre identificado como prueba.
 *                                   live: NO SE PUEDE ACTIVAR en esta versión (no hay adaptador real) y, aunque lo
 *                                   hubiera, exige todas las barreras confirmadas y la aprobación del propietario.
 *   COMMERCE_ENFORCE=off|on         off por defecto: nadie pierde ninguna función; solo se informa de qué incluye cada
 *                                   plan. on: el servidor bloquea lo avanzado que no esté incluido.
 *   ANALYTICS_MODE=off|opt-in|opt-out  off por defecto: no se guarda ningún evento de producto (J.3).
 *   BILLING_SANDBOX_SECRET          secreto de firma de los webhooks simulados (≥ 32 caracteres; en desarrollo se
 *                                   genera uno al arrancar si falta).
 *   COMMERCE_GATES_CONFIRMED        lista de barreras que el propietario confirma (ver RELEASE_GATES).
 *   COMMERCE_OWNER_APPROVAL         frase exacta de aprobación del propietario para cobrar (OWNER_PHRASE).
 *
 * Los entornos: desarrollo, demostración, sandbox, beta privada y comercial se distinguen con APP_ENV + BILLING_MODE
 * (ver `environmentOf`). Las barreras se comprueban en el servidor al arrancar; un error impide arrancar.
 */
import type { Env } from '../config/env-check.js';
import { flag } from '../config/env-check.js';

export type BillingMode = 'off' | 'sandbox' | 'live';
export type AnalyticsMode = 'off' | 'opt-in' | 'opt-out';

export interface CommerceConfig {
  billing: BillingMode;
  enforce: 'off' | 'on';
  analytics: AnalyticsMode;
  sandboxSecret: string | null;
  confirmed: string[];
  ownerApproved: boolean;
}

export const OWNER_PHRASE = 'Autorizo los cobros reales de Balance';

/** Condiciones para cobrar de verdad. Ninguna se da por cumplida sin que el propietario la confirme. */
export const RELEASE_GATES: { id: string; label: string; blocker: string | null }[] = [
  { id: 'https', label: 'HTTPS de extremo a extremo y HSTS activo', blocker: 'RT1 / D015' },
  { id: 'security', label: 'Sesiones revocables (AUTH_SESSIONS) y administración protegida', blocker: 'B048' },
  { id: 'backups', label: 'Copias de seguridad automáticas verificadas', blocker: 'B049' },
  { id: 'restore', label: 'Restauración ensayada y documentada', blocker: 'B049' },
  { id: 'integrations', label: 'Integraciones acumuladas validadas en Windows y dispositivos', blocker: 'B034 / B041 / B048 / B055' },
  { id: 'billing-provider', label: 'Proveedor de cobro contratado, adaptador real implementado y probado en su sandbox', blocker: 'M08 (sin contratar)' },
  { id: 'reconciliation', label: 'Conciliación diaria con el proveedor probada', blocker: 'M08' },
  { id: 'licenses', label: 'Licencias comerciales de datos de mercado', blocker: 'B045' },
  { id: 'legal', label: 'Términos, privacidad, condiciones de suscripción y desistimiento revisados y publicados', blocker: 'B040 / B058' },
  { id: 'privacy', label: 'Revisión de privacidad (bases jurídicas, encargados, transferencias)', blocker: 'B040' },
  { id: 'shared-data', label: 'Propiedad de datos compartidos al borrar una cuenta', blocker: 'B054 (resuelto en código; revisión jurídica pendiente)' },
  { id: 'support', label: 'Soporte atendido y tiempos de respuesta definidos', blocker: null },
  { id: 'admin', label: 'Administración comercial activada con sus requisitos de seguridad', blocker: 'B048' },
  { id: 'mobile', label: 'Validación en iPhone y Android', blocker: 'B055' },
  { id: 'owner', label: 'Aprobación expresa del propietario', blocker: null },
];

/** No existe todavía ningún adaptador de cobro real en el código (F.2): el modo live no puede arrancar. */
export const REAL_ADAPTERS: string[] = [];

export function readCommerce(env: Env, problems: string[] = []): CommerceConfig {
  const rawBilling = (env.BILLING_MODE || 'off').trim().toLowerCase();
  const billing: BillingMode = rawBilling === 'sandbox' ? 'sandbox' : rawBilling === 'live' ? 'live' : 'off';
  if (!['off', 'sandbox', 'live'].includes(rawBilling)) problems.push('BILLING_MODE solo admite off, sandbox o live; se usa off.');
  const rawAnalytics = (env.ANALYTICS_MODE || 'off').trim().toLowerCase();
  const analytics: AnalyticsMode = rawAnalytics === 'opt-in' ? 'opt-in' : rawAnalytics === 'opt-out' ? 'opt-out' : 'off';
  if (!['off', 'opt-in', 'opt-out'].includes(rawAnalytics)) problems.push('ANALYTICS_MODE solo admite off, opt-in u opt-out; se usa off.');
  const secret = env.BILLING_SANDBOX_SECRET?.trim() || null;
  return {
    billing,
    enforce: flag(env, 'COMMERCE_ENFORCE', false, problems) ? 'on' : 'off',
    analytics,
    sandboxSecret: secret,
    confirmed: (env.COMMERCE_GATES_CONFIRMED || '').split(',').map((s) => s.trim()).filter(Boolean),
    ownerApproved: (env.COMMERCE_OWNER_APPROVAL || '').trim() === OWNER_PHRASE,
  };
}

export type CommerceReport = { errors: string[]; warnings: string[]; commerce: CommerceConfig; pendingGates: string[] };

export function validateCommerce(env: Env): CommerceReport {
  const warnings: string[] = [];
  const errors: string[] = [];
  const commerce = readCommerce(env, warnings);
  const production = env.NODE_ENV === 'production';
  const staging = (env.APP_ENV || '').trim().toLowerCase() === 'staging';
  const pendingGates = RELEASE_GATES.filter((g) => !commerce.confirmed.includes(g.id)).map((g) => g.id);
  if (commerce.billing === 'sandbox' && production && !staging) {
    errors.push('BILLING_MODE=sandbox no puede ir en producción: los usuarios verían un pago simulado. Usa APP_ENV=staging.');
  }
  if (commerce.billing === 'sandbox' && commerce.sandboxSecret && commerce.sandboxSecret.length < 32) errors.push('BILLING_SANDBOX_SECRET necesita al menos 32 caracteres.');
  if (commerce.billing === 'sandbox' && !commerce.sandboxSecret && (production || staging)) errors.push('BILLING_MODE=sandbox fuera de desarrollo necesita BILLING_SANDBOX_SECRET.');
  if (commerce.billing === 'live') {
    if (!REAL_ADAPTERS.length) errors.push('BILLING_MODE=live: no hay ningún adaptador de cobro real implementado. Los cobros reales siguen desactivados.');
    if (pendingGates.length) errors.push(`BILLING_MODE=live: faltan barreras por confirmar (${pendingGates.join(', ')}).`);
    if (!commerce.ownerApproved) errors.push('BILLING_MODE=live: falta la aprobación expresa del propietario (COMMERCE_OWNER_APPROVAL).');
    if (env.BALANCE_COMMERCIAL_MODE?.trim().toLowerCase() !== 'on') errors.push('BILLING_MODE=live exige BALANCE_COMMERCIAL_MODE=on (licencias de datos, B045).');
    if (!flag(env, 'HSTS', false) || !flag(env, 'AUTH_SESSIONS', false)) errors.push('BILLING_MODE=live exige HSTS=on y AUTH_SESSIONS=on.');
  }
  if (commerce.enforce === 'on' && commerce.billing === 'off') warnings.push('COMMERCE_ENFORCE=on sin cobros: solo tendrán lo avanzado quienes tengan una concesión.');
  if (commerce.analytics !== 'off') warnings.push('ANALYTICS_MODE activo: requiere la revisión de privacidad (base jurídica y aviso) antes de usarlo con usuarios reales.');
  return { errors, warnings, commerce, pendingGates };
}

/** Entorno lógico del producto (P): desarrollo, demostración, sandbox, beta privada o comercial. */
export function environmentOf(env: Env, commerce: CommerceConfig): 'desarrollo' | 'demostración' | 'sandbox' | 'beta privada' | 'comercial' {
  const appEnv = (env.APP_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
  if (commerce.billing === 'live') return 'comercial';
  if (commerce.billing === 'sandbox') return 'sandbox';
  if (appEnv === 'production' && env.NODE_ENV === 'production') return 'beta privada';
  if (appEnv === 'staging') return 'demostración';
  return 'desarrollo';
}
