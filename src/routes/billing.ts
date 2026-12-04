/**
 * MACROFASE 08 (F/G) — Suscripción del usuario.
 *
 *   GET  /api/billing/catalog                 planes, precios provisionales y matriz (público, sin datos de nadie)
 *   GET  /api/billing/me                      plan efectivo, estado, renovación y qué incluye
 *   POST /api/billing/checkout                { tier, interval } → enlace al checkout (precio del servidor)
 *   GET  /api/billing/checkout/:id            resumen de un checkout propio (para la página de prueba)
 *   POST /api/billing/sandbox/checkout/:id    { result: success | decline | cancel } — SOLO modo sandbox
 *   POST /api/billing/sandbox/simulate        { kind } — SOLO modo sandbox: renovar, fallo de cobro, reembolso…
 *   POST /api/billing/cancel                  cancela la renovación (conserva el acceso hasta el fin del periodo)
 *   POST /api/billing/resume                  deshace la cancelación programada
 *   POST /api/billing/change                  { tier, interval } cambiar de plan
 *   GET  /api/billing/invoices                facturas propias (las de prueba van marcadas)
 *
 * El acceso NUNCA se concede aquí: solo cuando llega el webhook verificado (ver services/commerce.ts). Con
 * BILLING_MODE=off las operaciones de cobro contestan 409 «no disponible» y la app sigue igual.
 */
import crypto from 'node:crypto';
import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, ipKey, rateLimit } from '../http.js';
import { BillingCheckout, BillingInvoice } from '../models/Commerce.js';
import { CURRENT_CATALOG, isInterval, isTier, planOf, priceOf, TIER_RANK, type Interval, type Tier } from '../commerce/catalog.js';
import { featureMap } from '../commerce/access.js';
import { effectiveAccess } from '../commerce/subscription.js';
import { SANDBOX_SIMULATIONS, type SandboxSimulation } from '../billing/sandbox.js';
import { billingProvider, commerceConfig, subscriptionOf } from '../services/commerce.js';
import { trackEvent } from '../services/analytics.js';
import { config } from '../config/env.js';

export const publicBilling = Router();

publicBilling.get('/catalog', rateLimit(60, 60_000, ipKey('catalog')), (_req, res) => {
  const cfg = commerceConfig();
  res.json({
    version: CURRENT_CATALOG.version,
    provisional: CURRENT_CATALOG.provisional,
    billing: cfg.billing === 'live' ? 'live' : cfg.billing,
    plans: CURRENT_CATALOG.plans.map((p) => ({ tier: p.tier, label: p.label, tagline: p.tagline, prices: p.prices, trialDays: p.trialDays, ai: p.aiMonthlyUsd > 0 })),
    features: CURRENT_CATALOG.features.map((f) => ({ key: f.key, label: f.label, group: f.group, free: f.free, plus: f.plus, intelligence: f.intelligence, status: f.status, note: f.note ?? null })),
  });
});

const router = Router();
router.use(authenticateToken);
router.use(requireGate);
const perUser = (req: AuthRequest) => `billing:${req.userId}`;
const owner = (req: AuthRequest) => req.userId as string;

function readChoice(body: unknown): { tier: Exclude<Tier, 'free'>; interval: Interval } {
  const raw = (body || {}) as Record<string, unknown>;
  // Solo plan e intervalo. Cualquier importe, precio o identificador que envíe el cliente se ignora.
  if (!isTier(raw.tier) || raw.tier === 'free') throw new HttpError(400, 'Elige Plus o Intelligence.');
  if (!isInterval(raw.interval)) throw new HttpError(400, 'Elige mensual o anual.');
  return { tier: raw.tier, interval: raw.interval };
}

function needProvider() {
  const provider = billingProvider();
  if (!provider) throw new HttpError(409, 'Las suscripciones todavía no están disponibles.', 'billing_off');
  return provider;
}

router.get('/me', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const cfg = commerceConfig();
  const { state, grants } = await subscriptionOf(userId);
  const access = effectiveAccess(state, grants, new Date());
  res.json({
    access,
    subscription: state.state === 'none' ? null : {
      state: state.state, tier: state.tier, interval: state.interval, source: state.source, periodEnd: state.periodEnd, trialEnd: state.trialEnd,
      cancelAtPeriodEnd: state.cancelAtPeriodEnd, pendingTier: state.pendingTier, graceUntil: state.graceUntil, test: state.provider === 'sandbox',
    },
    grants: grants.filter((g) => !g.revokedAt).map((g) => ({ kind: g.kind, tier: g.tier, until: g.until })),
    features: featureMap(access, cfg.enforce),
    billing: cfg.billing,
    enforce: cfg.enforce,
    catalogVersion: state.catalogVersion || CURRENT_CATALOG.version,
  });
}));

router.post('/checkout', rateLimit(10, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const { tier, interval } = readChoice(req.body);
  const provider = needProvider();
  const { state, grants } = await subscriptionOf(userId);
  const access = effectiveAccess(state, grants, new Date());
  // Acceso interno (el del creador): todo incluido y nunca se le cobra; no se abre ningún pago.
  if (access.basis === 'internal') throw new HttpError(409, 'Tu cuenta tiene acceso interno: todo incluido y sin coste.', 'internal_access');
  if (access.basis === 'subscription' && TIER_RANK[access.tier] >= TIER_RANK[tier]) throw new HttpError(409, 'Ya tienes este plan. Para cambiarlo, usa «Cambiar de plan».', 'already_subscribed');
  if (access.basis === 'subscription') throw new HttpError(409, 'Ya tienes una suscripción: usa «Cambiar de plan».', 'use_change');
  const price = priceOf(tier, interval);
  if (!price) throw new HttpError(400, 'Esa combinación de plan y periodicidad no existe.');
  const plan = planOf(tier);
  // Prueba gratuita solo la primera vez (nunca hubo suscripción).
  const trialDays = state.state === 'none' ? plan.trialDays : 0;
  const sessionId = crypto.randomBytes(12).toString('hex');
  const checkout = await BillingCheckout.create({
    userId, sessionId, provider: provider.id, tier, interval, amountCents: price.amountCents, currency: price.currency, catalogVersion: CURRENT_CATALOG.version,
    trialDays, status: 'open', test: provider.test, expiresAt: new Date(Date.now() + 30 * 60_000),
  });
  const result = await provider.createCheckout({ sessionId, userId, tier, interval, amountCents: price.amountCents, currency: 'EUR', catalogVersion: CURRENT_CATALOG.version, trialDays, returnUrl: '/' });
  void trackEvent(userId, 'checkout_started', { tier, interval });
  res.status(201).json({ sessionId: checkout.sessionId, url: result.url, test: result.test });
}));

router.get('/checkout/:id', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const doc = await BillingCheckout.findOne({ userId, sessionId: String(req.params.id) }).lean();
  if (!doc) throw new HttpError(404, 'Ese pago no existe.');
  const plan = planOf(doc.tier as Tier);
  res.json({
    sessionId: doc.sessionId, tier: doc.tier, label: plan.label, interval: doc.interval, amountCents: doc.amountCents, currency: doc.currency,
    trialDays: doc.trialDays, status: doc.expiresAt.getTime() < Date.now() && doc.status === 'open' ? 'expired' : doc.status, test: doc.test,
    vatIncluded: true, catalogVersion: doc.catalogVersion,
  });
}));

router.post('/sandbox/checkout/:id', rateLimit(20, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const provider = needProvider();
  if (provider.id !== 'sandbox') throw new HttpError(404, 'No encontrado.');
  const result = String((req.body as Record<string, unknown> | undefined)?.result || '');
  if (!['success', 'decline', 'cancel'].includes(result)) throw new HttpError(400, 'Resultado no válido.');
  // Se reclama el checkout de forma atómica: dos pulsaciones no lo completan dos veces.
  const doc = await BillingCheckout.findOneAndUpdate(
    { userId, sessionId: String(req.params.id), status: 'open', expiresAt: { $gt: new Date() } },
    { $set: { status: result === 'success' ? 'completed' : result === 'decline' ? 'declined' : 'cancelled' } },
    { new: true },
  ).lean();
  if (!doc) throw new HttpError(409, 'Este pago ya no está abierto.', 'checkout_closed');
  if (result === 'success') {
    await provider.completeCheckout({ sessionId: doc.sessionId, userId, tier: doc.tier as 'plus' | 'intelligence', interval: doc.interval as Interval, amountCents: doc.amountCents, currency: 'EUR', catalogVersion: doc.catalogVersion, trialDays: doc.trialDays, returnUrl: '/' });
  }
  res.json({ status: doc.status });
}));

router.post('/sandbox/simulate', rateLimit(30, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const provider = needProvider();
  if (provider.id !== 'sandbox' || config.nodeEnv === 'production') throw new HttpError(404, 'No encontrado.');
  const kind = String((req.body as Record<string, unknown> | undefined)?.kind || '') as SandboxSimulation;
  if (!SANDBOX_SIMULATIONS.includes(kind)) throw new HttpError(400, 'Simulación no válida.');
  const { state } = await subscriptionOf(userId);
  if (!state.providerRef || state.provider !== 'sandbox') throw new HttpError(409, 'No tienes una suscripción de prueba.');
  const price = state.interval ? priceOf(state.tier, state.interval) : null;
  const outcome = await provider.simulate(kind, state, userId, price?.amountCents ?? 0);
  res.json({ outcome });
}));

async function paidSubscription(userId: string) {
  const { state } = await subscriptionOf(userId);
  if (!state.providerRef || ['none', 'expired', 'refunded', 'revoked'].includes(state.state)) throw new HttpError(409, 'No tienes una suscripción activa.', 'no_subscription');
  return state;
}

router.post('/cancel', rateLimit(10, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const provider = needProvider();
  const state = await paidSubscription(userId);
  if (state.cancelAtPeriodEnd) {
    res.json({ ok: true, until: state.periodEnd });
    return;
  }
  await provider.cancelAtPeriodEnd(state.providerRef!, userId);
  const after = await subscriptionOf(userId);
  res.json({ ok: true, until: after.state.periodEnd, state: after.state.state });
}));

router.post('/resume', rateLimit(10, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const provider = needProvider();
  const state = await paidSubscription(userId);
  if (!state.cancelAtPeriodEnd) throw new HttpError(409, 'Tu suscripción ya se renueva.');
  await provider.resume(state.providerRef!, userId);
  res.json({ ok: true, state: (await subscriptionOf(userId)).state.state });
}));

router.post('/change', rateLimit(10, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const { tier, interval } = readChoice(req.body);
  const provider = needProvider();
  const state = await paidSubscription(userId);
  if (state.tier === tier && state.interval === interval) throw new HttpError(409, 'Ya tienes este plan.');
  if (!priceOf(tier, interval)) throw new HttpError(400, 'Esa combinación de plan y periodicidad no existe.');
  await provider.changePlan(state.providerRef!, tier, interval, userId, state);
  const after = (await subscriptionOf(userId)).state;
  res.json({ ok: true, tier: after.tier, pendingTier: after.pendingTier, periodEnd: after.periodEnd });
}));

router.get('/invoices', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const rows = await BillingInvoice.find({ userId }).sort({ at: -1 }).limit(60).select('number kind amountCents currency periodStart periodEnd at test').lean();
  res.json({ invoices: rows });
}));

export default router;
