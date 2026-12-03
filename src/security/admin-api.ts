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

export default router;
