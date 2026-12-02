import { Router } from 'express';
import { Movement } from '../models/Movement.js';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asDay, asId, asMoney, asOptionalMoney, asText, asTicker, asType } from '../validate.js';
import { createMovementOnce, createSwapOnce, deleteMovementOnce, updateMovementOnce, type MovementInput } from '../services/ledger.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import { syncInvestPlans } from '../services/invest-watch.js';
import { findOverlaps } from '../services/quick-entry.js';
import { setFlowKindOnce } from '../services/quick-entry.js';
import { FLOW_KINDS } from '../domain/flows.js';
import { PERIOD_KINDS, PERIOD_TYPES, type MovementPeriod } from '../domain/period.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

function escaped(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 5.H.2: forma del periodo. Las reglas de fechas (semana, mes, fecha contable) las aplica el libro. */
function readPeriod(raw: unknown): MovementPeriod | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'object') throw new HttpError(400, 'El periodo no es válido.', 'invalid_period');
  const value = raw as Record<string, unknown>;
  const kind = value.kind as MovementPeriod['kind'];
  if (!PERIOD_KINDS.includes(kind)) throw new HttpError(400, 'El periodo tiene que ser una semana, un mes o unas fechas.', 'invalid_period');
  return { kind, from: asDay(value.from, 'El inicio del periodo'), to: asDay(value.to, 'El final del periodo') };
}

function readFlowKind(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || !(FLOW_KINDS as readonly string[]).includes(raw)) throw new HttpError(400, 'El significado del movimiento no es válido.', 'invalid_flow_kind');
  return raw;
}

function readInput(body: Record<string, unknown>): MovementInput {
  const type = asType(body.type);
  const apply = body.applyToBalances !== false;
  const currency = asTicker(body.currency || 'EUR');
  const direction = body.direction == null || body.direction === '' ? undefined : body.direction === 'in' || body.direction === 'out' ? body.direction : undefined;
  const coinPass = type === 'transfer' && body.holdingId != null && String(body.holdingId) !== '';
  if (type === 'adjustment' && apply && !direction) throw new HttpError(400, 'El ajuste tiene que decir si el saldo sube o baja.');
  return {
    type,
    date: asDay(body.date, 'La fecha'),
    amount: asMoney(body.amount, 'El importe'),
    currency,
    eurPerUnit: currency !== 'EUR' && apply ? asMoney(body.eurPerUnit, 'El tipo de cambio') : asOptionalMoney(body.eurPerUnit, 'El tipo de cambio'),
    category: asText(body.category, 'La categoría', 80, false),
    description: asText(body.description, 'La descripción', 500, false),
    accountId: asId(body.accountId, 'La cuenta') as string,
    counterAccountId: asId(body.counterAccountId, 'La cuenta de destino', type === 'transfer' && apply),
    holdingId: asId(body.holdingId, 'El activo', ((type === 'buy' || type === 'sell') && apply) || (coinPass && apply)),
    counterHoldingId: asId(body.counterHoldingId, 'El activo de destino', coinPass && apply),
    quantity: ((type === 'buy' || type === 'sell') && apply) || (coinPass && apply) ? asMoney(body.quantity, 'La cantidad') : asOptionalMoney(body.quantity, 'La cantidad'),
    direction,
    fee: asOptionalMoney(body.fee, 'La comisión'),
    applyToBalances: apply,
    confirmDuplicate: Boolean(body.confirmDuplicate),
    // Sin `period` en el cuerpo no se toca el que tuviera (editar desde la hoja normal lo conserva).
    ...(body.period !== undefined ? { period: readPeriod(body.period) } : {}),
    // 5.B.6: retención (solo en dividendos y otros cobros de inversión). Informativa: no mueve saldos.
    ...(body.withholding !== undefined ? { withholding: type === 'reward' ? asOptionalMoney(body.withholding, 'La retención') : null } : {}),
    // MACROFASE 03 (2.1): significado financiero explícito (el libro comprueba que encaja con el tipo).
    ...(body.flowKind !== undefined ? { flowKind: readFlowKind(body.flowKind) } : {}),
  };
}

/**
 * Lo que identifica la operación para la clave de idempotencia (B018). `confirmDuplicate` no cuenta:
 * confirmar un duplicado avisado es la misma intención, y el aviso (409) no guardó nada.
 */
function intentOf(input: MovementInput) {
  const { confirmDuplicate: _confirm, ...rest } = input;
  return rest;
}

router.get(
  '/count',
  asyncRoute(async (req, res) => {
    const count = await Movement.countDocuments({ userId: owner(req as AuthRequest) });
    res.json({ count });
  }),
);

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const filter: Record<string, unknown> = { userId };
    const and: Record<string, unknown>[] = [];
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : '';
    if (accountId) and.push({ $or: [{ accountId }, { counterAccountId: accountId }] });
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      const pattern = new RegExp(escaped(q), 'i');
      and.push({ $or: [{ description: pattern }, { category: pattern }] });
    }
    if (and.length) filter.$and = and;
    if (typeof req.query.type === 'string' && req.query.type) filter.type = req.query.type;
    const date: Record<string, string> = {};
    if (typeof req.query.from === 'string' && req.query.from) date.$gte = req.query.from;
    if (typeof req.query.to === 'string' && req.query.to) date.$lte = req.query.to;
    if (Object.keys(date).length) filter.date = date;
    const paging = req.query.page != null || req.query.pageSize != null;
    const askedSize = Number(req.query.pageSize);
    const askedPage = Number(req.query.page);
    const pageSize = paging ? Math.min(Math.max(Number.isFinite(askedSize) && askedSize > 0 ? Math.floor(askedSize) : 2000, 1), 2000) : 5000;
    const page = paging ? Math.max(Number.isFinite(askedPage) && askedPage > 0 ? Math.floor(askedPage) : 0, 0) : 0;
    const movements = await Movement.find(filter).sort({ date: -1, createdAt: -1 }).skip(page * pageSize).limit(pageSize);
    res.json({ movements, ...(paging ? { complete: movements.length < pageSize } : {}) });
  }),
);

/** 5.H.5: solo lectura. Qué otros movimientos de la misma cuenta, tipo y categoría cubren ese periodo. */
router.get(
  '/overlap',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const type = String(req.query.type || '');
    if (!PERIOD_TYPES.has(type)) throw new HttpError(400, 'Solo un ingreso o un gasto puede resumir un periodo.');
    const from = asDay(req.query.from, 'El inicio del periodo');
    const to = asDay(req.query.to, 'El final del periodo');
    if (from > to) throw new HttpError(400, 'El periodo tiene que empezar antes de terminar.', 'invalid_period');
    const overlaps = await findOverlaps(userId, {
      accountId: asId(req.query.accountId, 'La cuenta') as string,
      type: type as 'income' | 'expense',
      category: asText(req.query.category, 'La categoría', 80, false),
      from,
      to,
      excludeId: asId(req.query.excludeId, 'El movimiento', false),
    });
    res.json(overlaps);
  }),
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const input = readInput(req.body || {});
    const outcome = await createMovementOnce(userId, input, idempotencyOf(req, 'POST /api/movements', intentOf(input)));
    // También en un reintento: si el primer intento se cortó antes de esto, aquí se completa (es idempotente).
    await syncInvestPlans(userId);
    sendOutcome(res, outcome);
  }),
);

/** Cambio (venta + compra en la misma cuenta) atómico: o se guardan las dos patas o ninguna (B020). */
router.post(
  '/swap',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const sell = readInput((body.sell || {}) as Record<string, unknown>);
    const buy = readInput((body.buy || {}) as Record<string, unknown>);
    const outcome = await createSwapOnce(userId, sell, buy, idempotencyOf(req, 'POST /api/movements/swap', { sell: intentOf(sell), buy: intentOf(buy) }));
    await syncInvestPlans(userId);
    sendOutcome(res, outcome);
  }),
);

/**
 * MACROFASE 03 (2.1): corregir solo el significado financiero (p. ej. confirmar que un gasto es principal de deuda).
 * No cambia importes, saldos, posiciones ni el informe fiscal.
 */
router.patch(
  '/:id/flow',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El movimiento') as string;
    const flowKind = readFlowKind((req.body || {}).flowKind);
    sendOutcome(res, await setFlowKindOnce(userId, id, flowKind, idempotencyOf(req, `PATCH /api/movements/${id}/flow`, { flowKind })));
  }),
);

router.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El movimiento') as string;
    const input = readInput(req.body || {});
    const outcome = await updateMovementOnce(userId, id, input, idempotencyOf(req, `PATCH /api/movements/${id}`, intentOf(input)));
    await syncInvestPlans(userId);
    sendOutcome(res, outcome);
  }),
);

router.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El movimiento') as string;
    const outcome = await deleteMovementOnce(userId, id, idempotencyOf(req, `DELETE /api/movements/${id}`, {}));
    await syncInvestPlans(userId);
    sendOutcome(res, outcome);
  }),
);

export default router;
