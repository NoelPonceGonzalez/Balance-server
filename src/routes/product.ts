/**
 * MACROFASE 08 (E/J) — Onboarding y preferencias de producto.
 *
 *   GET   /api/product/onboarding      progreso guardado y si conviene mostrarlo (solo a cuentas nuevas sin datos)
 *   PATCH /api/product/onboarding      { goals?, step?, firstStep?, completed?, skipped? }
 *   GET   /api/product/preferences     { analytics }
 *   PATCH /api/product/preferences     { analytics: 'on' | 'off' }
 *   POST  /api/product/events          { name, props } — lista cerrada; no hace nada con ANALYTICS_MODE=off
 *
 * Nada de esto bloquea funciones: saltarse el onboarding no quita nada (E.5). No se infiere ningún perfil de riesgo.
 */
import { Router } from 'express';
import { authenticateToken, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { User } from '../models/User.js';
import { Account } from '../models/Account.js';
import { Movement } from '../models/Movement.js';
import { trackEvent } from '../services/analytics.js';
import { commerceConfig } from '../services/commerce.js';
import { readOnboarding, ONBOARDING_GOALS, FIRST_STEPS } from '../commerce/onboarding.js';

const router = Router();
router.use(authenticateToken);
const owner = (req: AuthRequest) => req.userId as string;
const perUser = (req: AuthRequest) => `product:${req.userId}`;

router.get('/onboarding', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const [user, accounts, movements] = await Promise.all([
    User.findById(userId).select('onboarding createdAt').lean() as Promise<{ onboarding?: Record<string, unknown> | null } | null>,
    Account.countDocuments({ userId }),
    Movement.countDocuments({ userId }).limit(1),
  ]);
  const state = readOnboarding(user?.onboarding ?? null);
  const fresh = accounts === 0 && movements === 0;
  res.json({ ...state, show: !state.completedAt && !state.skippedAt && fresh });
}));

router.patch('/onboarding', rateLimit(60, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const body = (req.body || {}) as Record<string, unknown>;
  const set: Record<string, unknown> = {};
  if (body.goals !== undefined) {
    if (!Array.isArray(body.goals)) throw new HttpError(400, 'Objetivos no válidos.');
    set.goals = [...new Set(body.goals.filter((g): g is string => typeof g === 'string' && (ONBOARDING_GOALS as readonly string[]).includes(g)))];
  }
  if (body.step !== undefined) {
    if (!['goals', 'first-step', 'done'].includes(String(body.step))) throw new HttpError(400, 'Paso no válido.');
    set.step = String(body.step);
  }
  if (body.firstStep !== undefined) {
    if (!(FIRST_STEPS as readonly string[]).includes(String(body.firstStep))) throw new HttpError(400, 'Primer paso no válido.');
    set.firstStep = String(body.firstStep);
  }
  const now = new Date();
  if (body.completed === true) set.completedAt = now;
  if (body.skipped === true) set.skippedAt = now;
  if (!Object.keys(set).length) throw new HttpError(400, 'Nada que guardar.');
  const before = (await User.findById(userId).select('onboarding').lean()) as { onboarding?: Record<string, unknown> | null } | null;
  if (!before) throw new HttpError(404, 'No existe.');
  const started = Boolean(before.onboarding?.startedAt);
  // Se guarda el objeto entero (el campo empieza en null): progreso guardado entre sesiones (E.5).
  const merged = { ...(before.onboarding || {}), ...set, ...(started ? {} : { startedAt: now }) };
  await User.updateOne({ _id: userId }, { $set: { onboarding: merged } });
  if (!started) void trackEvent(userId, 'onboarding_started', {});
  if (body.completed === true) void trackEvent(userId, 'onboarding_completed', {});
  if (body.skipped === true) void trackEvent(userId, 'onboarding_skipped', {});
  const after = (await User.findById(userId).select('onboarding').lean()) as { onboarding?: Record<string, unknown> | null } | null;
  res.json(readOnboarding(after?.onboarding ?? null));
}));

router.get('/preferences', asyncRoute(async (req, res) => {
  const user = (await User.findById(owner(req as AuthRequest)).select('analytics').lean()) as { analytics?: string | null } | null;
  res.json({ analytics: user?.analytics ?? null, mode: commerceConfig().analytics });
}));

router.patch('/preferences', rateLimit(30, 60_000, perUser), asyncRoute(async (req, res) => {
  const value = (req.body as Record<string, unknown> | undefined)?.analytics;
  if (value !== 'on' && value !== 'off') throw new HttpError(400, 'Elige sí o no.');
  await User.updateOne({ _id: owner(req as AuthRequest) }, { $set: { analytics: value } });
  res.json({ analytics: value });
}));

/** Eventos que puede enviar el cliente (el resto los registra el servidor). */
const CLIENT_EVENTS = new Set(['demo_opened', 'compare_opened', 'first_account', 'first_movement', 'first_plan', 'first_import', 'first_ai_question', 'active']);

router.post('/events', rateLimit(120, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const name = String(body.name || '');
  if (!CLIENT_EVENTS.has(name)) throw new HttpError(400, 'Evento no admitido.');
  const stored = await trackEvent(owner(req as AuthRequest), name, (body.props as Record<string, unknown>) || {});
  res.json({ stored });
}));

export default router;
