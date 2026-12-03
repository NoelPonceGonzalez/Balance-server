/**
 * MACROFASE 06 (L): administración interna por HTTP. DESACTIVADA por defecto (ADMIN_API=off): sin activarla, la
 * ruta ni siquiera se monta y la herramienta local src/scripts/ai-admin.ts sigue siendo la única vía.
 *
 * Para activarla hacen falta, a la vez (env-check.ts impide arrancar si falta algo):
 *   ADMIN_API=on · AUTH_SESSIONS=on (sesiones revocables) · en producción HTTPS de extremo a extremo (HSTS=on).
 * Y en cada petición:
 *   1. sesión de dispositivo válida (token con `sid`, no el de 365 días);
 *   2. rol concedido en la base con la herramienta local (nunca por parámetro del cliente);
 *   3. código o huella confirmados hace menos de 15 minutos (cabecera X-Balance-Gate reciente);
 *   4. en producción, petición por HTTPS;
 *   5. permiso concreto para la acción; las que cambian algo exigen además confirmar repitiendo el identificador.
 * Cada petición, también las de lectura, queda en el registro de administración. Nada de esto devuelve datos
 * financieros de usuarios.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import os from 'os';
import { config } from '../config/env.js';
import { isDbConnected } from '../config/database.js';
import { authenticateToken, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { AdminGrant } from '../models/AdminGrant.js';
import { AiAdminLog, AiFlags } from '../models/AiAdmin.js';
import { AiReservation } from '../models/AiBudget.js';
import { AiUsage } from '../models/AiUsage.js';
import { AiEntitlement } from '../models/AiAccess.js';
import { activeRoles, can, freshGate, NEEDS_CONFIRMATION, type AdminPermission, type AdminRole } from './admin-rbac.js';
import { AdminInputError, entitlementPatch, flagsPatch, usageMetrics, type UsageRow } from '../ai/admin.js';
import { planReconcile, summarizeUncertain } from '../ai/reconcile-service.js';
import { MongoBudgetLedger } from '../ai/store-mongo.js';
import { metricsSnapshot } from '../ops/metrics.js';
import { jobStates } from '../ops/jobs.js';
import { evaluateAlerts } from '../ops/alerts.js';
import { User } from '../models/User.js';
import { BillingEventRecord, BillingInvoice, OpsCost, ProductEvent, Subscription, SupportTicket } from '../models/Commerce.js';
import { businessSnapshot } from '../commerce/business.js';
import { readCommerce, validateCommerce } from '../commerce/gates.js';
import { productMetrics } from '../commerce/product-events.js';
import { cleanTicketText } from '../commerce/support.js';
import { grant as grantAccess, revokeGrant } from '../services/commerce.js';

type AdminRequest = AuthRequest & { adminRoles?: AdminRole[] };

const router = Router();

async function audit(req: AdminRequest, action: string, target: string | null, after: unknown = null) {
  await AiAdminLog.create({ actor: `admin:${String(req.userId).slice(-6)}`, action: `api:${action}`.slice(0, 60), target, before: null, after, host: os.hostname().slice(0, 60) });
}

/** Pasos 1–4: sesión de dispositivo, rol en la base, gate reciente y HTTPS en producción. */
async function adminGuard(req: Request, res: Response, next: NextFunction) {
  const r = req as AdminRequest;
  if (!r.sessionId) {
    res.status(403).json({ error: 'La administración exige una sesión de dispositivo.', code: 'admin_session' });
    return;
  }
  if (config.nodeEnv === 'production' && !req.secure) {
    res.status(403).json({ error: 'La administración solo funciona por HTTPS.', code: 'admin_https' });
    return;
  }
  const grant = await AdminGrant.findOne({ userId: r.userId }).lean();
  const roles = activeRoles(grant as never, new Date());
  if (!roles.length) {
    // Misma respuesta que una ruta inexistente: no se confirma que exista la administración.
    res.status(404).json({ error: 'No encontrado.' });
    return;
  }
  const header = req.get('x-balance-gate') || '';
  let payload: { purpose?: string; userId?: string; iat?: number } | null = null;
  try {
    payload = jwt.verify(header, config.jwtSecret, { algorithms: ['HS256'] }) as unknown as typeof payload;
  } catch {
    payload = null;
  }
  if (!freshGate(payload, String(r.userId), Math.floor(Date.now() / 1000))) {
    res.status(401).json({ error: 'Confirma tu código o tu huella para administrar.', code: 'lock' });
    return;
  }
  r.adminRoles = roles;
  next();
}

function allow(permission: AdminPermission) {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = req as AdminRequest;
    if (!can(r.adminRoles || [], permission)) {
      res.status(403).json({ error: 'Tu rol no permite esta acción.', code: 'admin_forbidden' });
      return;
    }
    if (NEEDS_CONFIRMATION.includes(permission)) {
      const expected = req.params.id || 'global';
      if (req.body?.confirm !== expected) {
        res.status(400).json({ error: `Para confirmar, envía confirm: "${expected}".`, code: 'admin_confirm' });
        return;
      }
    }
    next();
  };
}

const perAdmin = (req: Request) => `admin:${(req as AuthRequest).userId}`;
router.use(authenticateToken, rateLimit(120, 60_000, perAdmin), adminGuard);

router.get('/status', allow('status.read'), asyncRoute(async (req, res) => {
  const metrics = metricsSnapshot();
  const jobs = jobStates();
  const uncertain = await AiReservation.countDocuments({ status: 'uncertain' });
  const alerts = evaluateAlerts({ metrics, jobs, dbConnected: isDbConnected(), now: Date.now(), ai: { uncertainReservations: uncertain } });
  await audit(req as AdminRequest, 'status', null);
  res.json({ db: isDbConnected() ? 'connected' : 'disconnected', metrics, jobs, alerts });
}));

router.get('/usage', allow('usage.read'), asyncRoute(async (req, res) => {
  const days = Math.min(400, Math.max(1, Number(req.query.dias) || 30));
  const rows = await AiUsage.find({ at: { $gte: new Date(Date.now() - days * 86_400_000) } }).select('userId feature model provider status error estimatedMicro reportedMicro demo').lean();
  await audit(req as AdminRequest, 'usage', null, { days });
  res.json({ days, metrics: usageMetrics(rows.map((row) => ({ ...row, userId: String(row.userId) }) as unknown as UsageRow)) });
}));

router.get('/reservations/uncertain', allow('reservations.read'), asyncRoute(async (req, res) => {
  const rows = await AiReservation.find({ status: 'uncertain' }).sort({ uncertainAt: -1 }).limit(200).lean();
  await audit(req as AdminRequest, 'uncertain', null, { count: rows.length });
  res.json(summarizeUncertain(rows.map((row) => ({ id: String(row._id), userId: String(row.userId), micro: row.micro, reason: row.reason ?? null, uncertainAt: row.uncertainAt ?? null })), new Date()));
}));

router.post('/reservations/:id/reconcile', allow('reservations.reconcile'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Esa reserva no existe.');
  const reservation = await AiReservation.findById(id).lean();
  let plan;
  try {
    plan = planReconcile(reservation ? { status: reservation.status, micro: reservation.micro } : null, { usd: String(req.body?.usd ?? ''), evidence: req.body?.evidence, actor: `admin:${String((req as AuthRequest).userId).slice(-6)}` });
  } catch (error) {
    if (error instanceof AdminInputError) throw new HttpError(400, error.message);
    throw error;
  }
  const ok = await new MongoBudgetLedger().reconcile(id, plan.actualMicro);
  if (!ok) throw new HttpError(409, 'No se pudo conciliar (¿ya conciliada?).');
  await AiReservation.updateOne({ _id: id }, { $set: { evidence: plan.evidence, reconciledBy: plan.actor } });
  await audit(req as AdminRequest, 'reconcile', String(reservation!.userId), { micro: plan.actualMicro, evidence: plan.evidence });
  res.json({ reconciled: true, deltaMicro: plan.deltaMicro, warning: plan.warning });
}));

router.get('/flags', allow('flags.read'), asyncRoute(async (req, res) => {
  const doc = await AiFlags.findOne({ key: 'global' }).lean();
  await audit(req as AdminRequest, 'flags.read', null);
  res.json({ off: doc?.off === true, providers: doc?.providers || [], features: doc?.features || [] });
}));

router.patch('/flags', allow('flags.write'), asyncRoute(async (req, res) => {
  const doc = await AiFlags.findOne({ key: 'global' }).lean();
  const current = { off: doc?.off === true, providers: doc?.providers || [], features: doc?.features || [] };
  const options = Object.fromEntries(Object.entries((req.body?.changes || {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  let next;
  try {
    next = flagsPatch(options, current);
  } catch (error) {
    if (error instanceof AdminInputError) throw new HttpError(400, error.message);
    throw error;
  }
  await AiFlags.updateOne({ key: 'global' }, { $set: { ...next, updatedBy: `admin:${String((req as AuthRequest).userId).slice(-6)}` } }, { upsert: true });
  await audit(req as AdminRequest, 'flags', null, next);
  res.json(next);
}));

router.get('/entitlements/:id', allow('entitlements.read'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No encontrado.');
  const doc = await AiEntitlement.findOne({ userId: id }).select('plan status until experimental allowedModels disabledFeatures').lean();
  await audit(req as AdminRequest, 'entitlement.read', id);
  res.json({ entitlement: doc ?? { plan: 'basic' } });
}));

router.patch('/entitlements/:id', allow('entitlements.write'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No encontrado.');
  const options = Object.fromEntries(Object.entries((req.body?.changes || {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  let set;
  try {
    set = entitlementPatch(options);
  } catch (error) {
    if (error instanceof AdminInputError) throw new HttpError(400, error.message);
    throw error;
  }
  await AiEntitlement.updateOne({ userId: id }, { $set: set }, { upsert: true });
  await audit(req as AdminRequest, 'entitlement', id, set);
  res.json({ updated: set });
}));

router.get('/audit', allow('audit.read'), asyncRoute(async (req, res) => {
  const rows = await AiAdminLog.find({}).sort({ at: -1 }).limit(Math.min(200, Number(req.query.n) || 50)).select('at actor action target after').lean();
  res.json({ rows });
}));

// ── MACROFASE 08 (I/K/J): administración comercial ─────────────────────────────────────────────────────────────
// Solo estado comercial, costes, soporte y métricas agregadas. Ninguna de estas rutas devuelve movimientos,
// saldos, patrimonio, conversaciones de IA ni nada financiero de un usuario (I.2).

router.get('/commerce/metrics', allow('commerce.read'), asyncRoute(async (req, res) => {
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [registered, subs, invoices, costs, usage] = await Promise.all([
    User.countDocuments({}),
    Subscription.find({}).select('state tier interval provider catalogVersion periodEnd graceUntil cancelAtPeriodEnd trialEnd').limit(100_000).lean(),
    BillingInvoice.find({ createdAt: { $gte: since } }).select('amountCents kind test').limit(100_000).lean(),
    OpsCost.find({ month }).select('category provider amount currency kind').lean(),
    AiUsage.aggregate([{ $match: { at: { $gte: new Date(`${month}-01T00:00:00Z`) }, demo: { $ne: true } } }, { $group: { _id: null, micro: { $sum: { $ifNull: ['$reportedMicro', { $ifNull: ['$estimatedMicro', 0] }] } } } }]),
  ]);
  const active30 = await ProductEvent.distinct('userKey', { name: 'active', at: { $gte: since } }).then((rows) => rows.length).catch(() => 0);
  const snapshot = businessSnapshot({
    now, registered, active30, subscriptions: subs as never, invoices: invoices as never, costs: costs as never,
    aiUsdMonth: ((usage[0]?.micro as number) || 0) / 1_000_000, usdToEur: 0.92, vatRate: 0.21,
  });
  await audit(req as AdminRequest, 'commerce.metrics', null);
  res.json({ month, ...snapshot, gates: validateCommerce(process.env).pendingGates, analyticsMode: readCommerce(process.env).analytics });
}));

router.get('/commerce/users/:id', allow('commerce.read'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No encontrado.');
  const doc = await Subscription.findOne({ userId: id }).select('state tier interval source provider periodEnd trialEnd cancelAtPeriodEnd graceUntil pendingTier grants lastEventAt').lean();
  const [invoices, events] = await Promise.all([
    BillingInvoice.countDocuments({ userId: id }),
    BillingEventRecord.find({ userId: id }).sort({ at: -1 }).limit(20).select('type occurredAt receivedAt result reason').lean(),
  ]);
  await audit(req as AdminRequest, 'commerce.user.read', id);
  res.json({ subscription: doc ?? null, invoices, events });
}));

router.post('/commerce/users/:id/grant', allow('commerce.write'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id) || !(await User.exists({ _id: id }))) throw new HttpError(404, 'No encontrado.');
  const body = (req.body || {}) as Record<string, unknown>;
  const kind = String(body.kind || '');
  const tier = String(body.tier || '');
  if (!['internal', 'beta', 'complimentary', 'promo'].includes(kind)) throw new HttpError(400, 'Tipo de concesión no válido.');
  if (!['plus', 'intelligence'].includes(tier)) throw new HttpError(400, 'Plan no válido.');
  const days = body.days == null ? null : Number(body.days);
  if (days != null && (!Number.isInteger(days) || days < 1 || days > 730)) throw new HttpError(400, 'Días entre 1 y 730.');
  const row = await grantAccess(id, kind as 'beta', tier as 'plus', days, String(body.note || ''));
  await audit(req as AdminRequest, 'commerce.grant', id, { kind, tier, days });
  res.status(201).json({ grant: row });
}));

router.post('/commerce/users/:id/grants/:grantId/revoke', allow('commerce.write'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No encontrado.');
  const done = await revokeGrant(id, String(req.params.grantId));
  await audit(req as AdminRequest, 'commerce.revoke', id, { grant: String(req.params.grantId), done });
  res.json({ revoked: done });
}));

router.get('/commerce/billing-incidents', allow('commerce.read'), asyncRoute(async (req, res) => {
  const rows = await BillingEventRecord.find({ result: 'ignored' }).sort({ at: -1 }).limit(100).select('provider type occurredAt receivedAt reason').lean();
  await audit(req as AdminRequest, 'commerce.incidents', null);
  res.json({ incidents: rows });
}));

router.get('/costs', allow('costs.read'), asyncRoute(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : new Date().toISOString().slice(0, 7);
  const rows = await OpsCost.find({ month }).sort({ category: 1 }).lean();
  res.json({ month, rows });
}));

router.post('/costs', allow('costs.write'), asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const month = String(body.month || '');
  const amount = Number(body.amount);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Mes no válido (AAAA-MM).');
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) throw new HttpError(400, 'Importe no válido.');
  const kind = String(body.kind || '');
  if (!['invoice', 'manual', 'estimate'].includes(kind)) throw new HttpError(400, 'Indica si es factura, apunte manual o estimación.');
  const doc = await OpsCost.create({ month, category: String(body.category || 'other'), provider: String(body.provider || '').slice(0, 60) || 'sin indicar', amount, currency: body.currency === 'USD' ? 'USD' : 'EUR', kind, note: String(body.note || '').slice(0, 200) });
  await audit(req as AdminRequest, 'costs.add', null, { month, category: doc.category, amount, kind });
  res.status(201).json({ id: String(doc._id) });
}));

router.get('/support', allow('support.read'), asyncRoute(async (req, res) => {
  const status = ['open', 'answered', 'closed'].includes(String(req.query.status)) ? String(req.query.status) : 'open';
  // Sin userId en la respuesta: soporte ve la consulta, no la cuenta ni sus datos.
  const rows = await SupportTicket.find({ status }).sort({ priority: -1, updatedAt: -1 }).limit(100).select('category subject body version platform status priority replies createdAt updatedAt').lean();
  res.json({ tickets: rows });
}));

router.patch('/support/:id', allow('support.write'), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No encontrado.');
  const body = (req.body || {}) as Record<string, unknown>;
  const set: Record<string, unknown> = {};
  if (body.status !== undefined) {
    if (!['open', 'answered', 'closed'].includes(String(body.status))) throw new HttpError(400, 'Estado no válido.');
    set.status = String(body.status);
  }
  if (body.priority !== undefined) {
    if (!['low', 'normal', 'high'].includes(String(body.priority))) throw new HttpError(400, 'Prioridad no válida.');
    set.priority = String(body.priority);
  }
  const reply = typeof body.reply === 'string' ? cleanTicketText(body.reply, 4000) : '';
  const update: Record<string, unknown> = {};
  if (Object.keys(set).length || reply) update.$set = { ...set, ...(reply && !set.status ? { status: 'answered' } : {}) };
  if (reply) update.$push = { replies: { from: 'support', body: reply, at: new Date() } };
  if (!Object.keys(update).length) throw new HttpError(400, 'Nada que cambiar.');
  const result = await SupportTicket.updateOne({ _id: id }, update);
  if (!result.matchedCount) throw new HttpError(404, 'No encontrado.');
  await audit(req as AdminRequest, 'support.update', id, { ...set, replied: Boolean(reply) });
  res.json({ ok: true });
}));

router.get('/analytics', allow('analytics.read'), asyncRoute(async (req, res) => {
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.end || '')) ? String(req.query.end) : new Date().toISOString().slice(0, 10);
  const from = new Date(Date.parse(`${end}T00:00:00Z`) - 90 * 86_400_000);
  const rows = await ProductEvent.find({ at: { $gte: from } }).select('userKey name day props').limit(500_000).lean();
  await audit(req as AdminRequest, 'analytics.read', null);
  res.json({ end, mode: readCommerce(process.env).analytics, metrics: productMetrics(rows as never, end) });
}));

export default router;
