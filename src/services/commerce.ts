/**
 * MACROFASE 08 — Servicio comercial: acceso efectivo de un usuario, proveedor de cobro según el modo, webhook y
 * concesiones. Las reglas están en commerce/*.ts (puras); aquí solo se leen y guardan datos.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import type { NextFunction, Request, Response } from 'express';
import { Subscription } from '../models/Commerce.js';
import { readCommerce, type CommerceConfig } from '../commerce/gates.js';
import { canUse, type FeatureVerdict } from '../commerce/access.js';
import { effectiveAccess, EMPTY_SUBSCRIPTION, type EffectiveAccess, type Grant, type GrantKind, type SubscriptionState } from '../commerce/subscription.js';
import type { Tier } from '../commerce/catalog.js';
import { processEvent, type ProcessOutcome } from '../billing/process.js';
import { MongoBillingStore, toState } from '../billing/store-mongo.js';
import { SandboxProvider } from '../billing/sandbox.js';
import { WebhookRejected, type BillingProvider } from '../billing/provider.js';
import { HttpError } from '../http.js';
import type { AuthRequest } from '../middleware/auth.js';
import { trackEvent } from './analytics.js';

let cached: CommerceConfig | null = null;
/** Secreto del simulador cuando no se configura (solo desarrollo): nuevo en cada arranque, nunca se registra. */
const devSecret = crypto.randomBytes(32).toString('hex');

export function commerceConfig(): CommerceConfig {
  if (!cached) cached = readCommerce(process.env);
  return cached;
}

/** Solo pruebas: cambia la configuración leída. */
export function setCommerceConfig(next: CommerceConfig | null): void {
  cached = next;
  provider = null;
}

export async function subscriptionOf(userId: string): Promise<{ state: SubscriptionState; grants: Grant[] }> {
  if (!mongoose.isValidObjectId(userId)) return { state: { ...EMPTY_SUBSCRIPTION }, grants: [] };
  const doc = (await Subscription.findOne({ userId }).lean()) as Record<string, unknown> | null;
  return { state: toState(doc) ?? { ...EMPTY_SUBSCRIPTION }, grants: ((doc?.grants as Grant[]) || []).map((g) => ({ ...g })) };
}

export async function accessOf(userId: string, now = new Date()): Promise<EffectiveAccess> {
  const { state, grants } = await subscriptionOf(userId);
  return effectiveAccess(state, grants, now);
}

export async function featureVerdict(userId: string, key: string): Promise<FeatureVerdict> {
  return canUse(key, await accessOf(userId), commerceConfig().enforce);
}

/**
 * Middleware: bloquea una función avanzada solo si el cumplimiento comercial está activo y no está incluida.
 * Con COMMERCE_ENFORCE=off (por defecto) no hace nada. `key` puede depender de la petición (o ser null: libre).
 */
export function requireFeature(key: string | ((req: Request) => string | null)) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (commerceConfig().enforce === 'off') return next();
      const feature = typeof key === 'function' ? key(req) : key;
      if (!feature) return next();
      const verdict = await featureVerdict(String((req as AuthRequest).userId), feature);
      if (verdict.allowed) return next();
      res.status(403).json({ error: 'Esta función no está incluida en tu plan.', code: 'feature_locked', feature, upgradeTo: verdict.upgradeTo });
    } catch (error) {
      next(error);
    }
  };
}

/** Para procesos periódicos (automatización, resúmenes): al dejar de tener acceso, dejan de ejecutarse. */
export async function featureRuns(userId: string, key: string): Promise<boolean> {
  if (commerceConfig().enforce === 'off') return true;
  return (await featureVerdict(userId, key)).allowed;
}

let provider: SandboxProvider | null = null;
const store = new MongoBillingStore();

export function billingProvider(): (BillingProvider & SandboxProvider) | null {
  const cfg = commerceConfig();
  if (cfg.billing !== 'sandbox') return null;
  if (!provider) provider = new SandboxProvider(cfg.sandboxSecret ?? devSecret, (raw, headers) => handleWebhook('sandbox', raw, headers));
  return provider;
}

/** Entrada única de los webhooks (HTTP o simulador): verificar, procesar y contestar. */
export async function handleWebhook(providerId: string, rawBody: string, headers: Record<string, string | undefined>): Promise<ProcessOutcome> {
  const current = billingProvider();
  if (!current || current.id !== providerId) throw new HttpError(404, 'No encontrado.');
  let event;
  try {
    event = current.verifyWebhook({ rawBody, headers, now: new Date() });
  } catch (error) {
    if (error instanceof WebhookRejected) throw new HttpError(400, 'Webhook rechazado.', `webhook_${error.code}`);
    throw error;
  }
  const outcome = await processEvent(store, event, new Date(), current.test);
  if (outcome.outcome === 'applied' && event.type === 'checkout.completed') void trackEvent(event.userId, 'subscription_confirmed', { tier: event.tier ?? 'free', interval: event.interval ?? 'month' });
  if (outcome.outcome === 'applied' && event.type === 'subscription.cancel_scheduled') void trackEvent(event.userId, 'subscription_cancelled', {});
  return outcome;
}

export async function grant(userId: string, kind: GrantKind, tier: Tier, days: number | null, note: string): Promise<Grant> {
  const now = new Date();
  const row: Grant = { id: crypto.randomBytes(6).toString('hex'), kind, tier, from: now.toISOString(), until: days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null, revokedAt: null, note: note.slice(0, 160) };
  await Subscription.updateOne({ userId }, { $push: { grants: row }, $setOnInsert: { ...EMPTY_SUBSCRIPTION } }, { upsert: true });
  return row;
}

export async function revokeGrant(userId: string, grantId: string): Promise<boolean> {
  const result = await Subscription.updateOne({ userId, 'grants.id': grantId, 'grants.revokedAt': null }, { $set: { 'grants.$.revokedAt': new Date().toISOString() } });
  return result.modifiedCount > 0;
}

/**
 * Borrado de cuenta (MACROFASE 08): antes de borrar, se pide al proveedor que no renueve. Las facturas se conservan
 * anonimizadas; los eventos que lleguen después de un usuario que ya no existe se ignoran (billing/process.ts).
 */
export async function stopBillingOnDelete(userId: string): Promise<void> {
  if (!mongoose.isValidObjectId(userId)) return;
  const { state } = await subscriptionOf(userId);
  if (!state.providerRef || state.cancelAtPeriodEnd || ['none', 'expired', 'cancelled', 'refunded', 'revoked'].includes(state.state)) return;
  const current = billingProvider();
  if (!current || current.id !== state.provider) return;
  try {
    await current.cancelAtPeriodEnd(state.providerRef, userId);
  } catch {
    // Sin conexión con el proveedor no se bloquea el borrado; queda para la conciliación (incidencias de cobro).
  }
}
