import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asDay, asId, asMoney, asText } from '../validate.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import {
  budgetsFor,
  calendar,
  categoriesOf,
  changeBudgetOnce,
  createBudgetOnce,
  financeOverview,
  fixedOverview,
  fixedStateOnce,
  quickRecent,
  saveCategoryOnce,
  type FixedAction,
} from '../services/personal-finance.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

function monthOf(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new HttpError(400, 'El mes no es válido (AAAA-MM).');
  return value;
}

/** 5.C — Mes: ingresos, gastos, ahorro, categorías, presupuestos, comparación y evolución (lo registrado). */
router.get('/overview', asyncRoute(async (req, res) => {
  res.json(await financeOverview(owner(req as AuthRequest), monthOf(req.query.month)));
}));

router.get('/categories', asyncRoute(async (req, res) => {
  res.json({ categories: await categoriesOf(owner(req as AuthRequest)) });
}));

/** Crear o ajustar una categoría (subcategoría, tipo, archivar). No reclasifica movimientos. */
router.post('/categories', asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const input = {
    name: asText(body.name, 'El nombre', 80),
    ...(body.parent !== undefined ? { parent: asText(body.parent, 'La categoría principal', 80, false) || null } : {}),
    ...(body.kind !== undefined ? { kind: (body.kind === 'income' || body.kind === 'both' ? body.kind : 'expense') as 'expense' | 'income' | 'both' } : {}),
    ...(body.archived !== undefined ? { archived: body.archived === true } : {}),
    ...(body.essential !== undefined ? { essential: body.essential === true } : {}),
  };
  sendOutcome(res, await saveCategoryOnce(owner(req as AuthRequest), input, idempotencyOf(req, 'POST /api/finance/categories', input)));
}));

router.get('/budgets', asyncRoute(async (req, res) => {
  res.json(await budgetsFor(owner(req as AuthRequest), monthOf(req.query.month)));
}));

router.post('/budgets', asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const input = { category: asText(body.category, 'La categoría', 80), amount: asMoney(body.amount, 'El importe'), from: monthOf(body.from) || '' };
  if (!input.from) throw new HttpError(400, 'Falta el mes de inicio.');
  sendOutcome(res, await createBudgetOnce(owner(req as AuthRequest), input, idempotencyOf(req, 'POST /api/finance/budgets', input)));
}));

router.patch('/budgets/:id', asyncRoute(async (req, res) => {
  const id = asId(req.params.id, 'El presupuesto') as string;
  const body = (req.body || {}) as Record<string, unknown>;
  const input = {
    ...(body.amount !== undefined ? { amount: asMoney(body.amount, 'El importe') } : {}),
    ...(body.fromMonth !== undefined ? { fromMonth: monthOf(body.fromMonth) || undefined } : {}),
    ...(body.archived !== undefined ? { archived: body.archived === true } : {}),
  };
  sendOutcome(res, await changeBudgetOnce(owner(req as AuthRequest), id, input, idempotencyOf(req, `PATCH /api/finance/budgets/${id}`, input)));
}));

/** Fijos de los planes con su categoría, estado y coste equivalente; suscripciones aparte. */
router.get('/fixed', asyncRoute(async (req, res) => {
  res.json(await fixedOverview(owner(req as AuthRequest)));
}));

const ACTIONS: FixedAction[] = ['skip', 'unskip', 'cancel', 'reactivate', 'tag'];

router.post('/fixed/state', asyncRoute(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const action = body.action as FixedAction;
  if (!ACTIONS.includes(action)) throw new HttpError(400, 'Acción no válida.');
  const input = {
    planId: asId(body.planId, 'El plan') as string,
    kind: (body.kind === 'interval' ? 'interval' : 'recurring') as 'recurring' | 'interval',
    itemId: asId(body.itemId, 'El fijo') as string,
    action,
    ...(body.date != null && body.date !== '' ? { date: asDay(body.date, 'La fecha') } : {}),
    ...(body.category !== undefined ? { category: asText(body.category, 'La categoría', 80, false) } : {}),
    ...(body.subscription !== undefined ? { subscription: body.subscription === true } : {}),
    ...(body.accountId !== undefined ? { accountId: asId(body.accountId, 'La cuenta', false) } : {}),
  };
  sendOutcome(res, await fixedStateOnce(owner(req as AuthRequest), input, idempotencyOf(req, 'POST /api/finance/fixed/state', input)));
}));

/** Calendario de lo previsto (máximo 93 días por consulta). */
router.get('/calendar', asyncRoute(async (req, res) => {
  const from = asDay(req.query.from, 'El inicio');
  const to = asDay(req.query.to, 'El final');
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span > 93) throw new HttpError(400, 'El calendario se pide por tramos de hasta 3 meses.');
  res.json(await calendar(owner(req as AuthRequest), from, to));
}));

router.get('/quick-recent', asyncRoute(async (req, res) => {
  res.json(await quickRecent(owner(req as AuthRequest)));
}));

export default router;
