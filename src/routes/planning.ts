import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asDay, asId } from '../validate.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import { planningOverview, simulate, updateGoalOnce } from '../services/planning.js';
import { readGoal } from './plans.js';
import { requireFeature } from '../services/commerce.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

function num(value: unknown, field: string, fallback?: number): number {
  if ((value == null || value === '') && fallback != null) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new HttpError(400, `${field} no es un número.`);
  return parsed;
}

/** 5.D — Objetivos con su progreso real, fondo de emergencia, capacidad y reservas (solo lectura). */
router.get('/', asyncRoute(async (req, res) => {
  res.json(await planningOverview(owner(req as AuthRequest)));
}));

/** Escenarios deterministas. No escribe nada. */
router.post('/simulate', requireFeature('planning.simulations'), asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  res.json(simulate({
    remaining: num(body.remaining, 'Lo que falta'),
    today: asDay(body.today, 'Hoy'),
    monthly: Math.max(0, num(body.monthly, 'La aportación', 0)),
    targetDate: asDay(body.targetDate, 'La fecha objetivo'),
    deltaMonthly: Math.abs(num(body.deltaMonthly, 'La variación', 100)),
    extra: Math.max(0, num(body.extra, 'La aportación extraordinaria', 0)),
    newDate: body.newDate ? asDay(body.newDate, 'La nueva fecha') : null,
    annualReturn: body.annualReturn == null || body.annualReturn === '' ? null : num(body.annualReturn, 'La rentabilidad'),
  }));
}));

/** Tipo, estado, prioridad y meses del fondo de un objetivo. */
router.patch('/goals/:id', asyncRoute(async (req, res) => {
  const id = asId(req.params.id, 'El objetivo') as string;
  const fields = readGoal((req.body || {}) as Record<string, unknown>);
  if (!Object.keys(fields).length) throw new HttpError(400, 'No hay nada que cambiar.');
  sendOutcome(res, await updateGoalOnce(owner(req as AuthRequest), id, fields, idempotencyOf(req, `PATCH /api/planning/goals/${id}`, fields)));
}));

export default router;
