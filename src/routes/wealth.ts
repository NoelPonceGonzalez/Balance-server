import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asCurrency, asDay, asId, asMoney, asOptionalMoney, asText } from '../validate.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import {
  addValuationOnce,
  archiveItemOnce,
  correctValuationOnce,
  createItemOnce,
  listItems,
  updateItemOnce,
  voidValuationOnce,
  wealthContract,
  wealthSeries,
  type ItemInput,
} from '../services/wealth.js';
import { LIQUIDITIES, type Liquidity, type WealthSide } from '../domain/wealth.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

function optionalDay(value: unknown, field: string): string | null {
  return value == null || value === '' ? null : asDay(value, field);
}

/** Valor de una valoración: admite 0 (deuda saldada); nunca negativo. */
function asValue(value: unknown, field: string): number {
  return asMoney(value, field, true);
}

function readItem(body: Record<string, unknown>, creating: boolean): ItemInput {
  const input: ItemInput = {};
  if (creating) {
    input.side = (body.side === 'asset' || body.side === 'liability' ? body.side : undefined) as WealthSide | undefined;
    input.name = asText(body.name, 'El nombre', 80);
    input.kind = asText(body.kind, 'El tipo', 40);
  } else {
    if (body.name !== undefined) input.name = asText(body.name, 'El nombre', 80);
    if (body.kind !== undefined) input.kind = asText(body.kind, 'El tipo', 40);
  }
  if (body.currency !== undefined || creating) input.currency = asCurrency(body.currency || 'EUR');
  if (body.eurPerUnit !== undefined) input.eurPerUnit = asOptionalMoney(body.eurPerUnit, 'El tipo de cambio');
  if (body.liquidity !== undefined) {
    if (body.liquidity !== null && body.liquidity !== '' && !LIQUIDITIES.includes(body.liquidity as Liquidity)) throw new HttpError(400, 'La liquidez no es válida.');
    input.liquidity = (body.liquidity || null) as Liquidity | null;
  }
  if (body.counts !== undefined) input.counts = body.counts !== false;
  if (body.linkedAssetId !== undefined) input.linkedAssetId = asId(body.linkedAssetId, 'El bien financiado', false);
  if (body.acquisitionValue !== undefined) input.acquisitionValue = body.acquisitionValue == null || body.acquisitionValue === '' ? null : asValue(body.acquisitionValue, 'El valor de adquisición');
  if (body.acquiredOn !== undefined) input.acquiredOn = optionalDay(body.acquiredOn, 'La fecha de adquisición');
  if (body.notes !== undefined) input.notes = asText(body.notes, 'Las notas', 500, false);
  if (creating && body.value != null && body.value !== '') {
    input.value = asValue(body.value, 'El valor');
    input.valueDate = optionalDay(body.valueDate, 'La fecha del valor');
  }
  return input;
}

function readValuation(body: Record<string, unknown>) {
  return {
    value: asValue(body.value, 'El valor'),
    date: optionalDay(body.date, 'La fecha') || undefined,
    note: asText(body.note, 'La nota', 200, false),
  };
}

/** Patrimonio neto, liquidez, financiación y distribución. `extras=1` sigue el mismo interruptor del Resumen. */
router.get(
  '/',
  asyncRoute(async (req, res) => {
    res.json(await wealthContract(owner(req as AuthRequest), req.query.extras === '1'));
  }),
);

router.get(
  '/series',
  asyncRoute(async (req, res) => {
    const days = Number(req.query.days ?? 365);
    if (!Number.isFinite(days)) throw new HttpError(400, 'El periodo no es válido.');
    res.json(await wealthSeries(owner(req as AuthRequest), days));
  }),
);

router.get(
  '/items',
  asyncRoute(async (req, res) => {
    res.json({ items: await listItems(owner(req as AuthRequest), req.query.archived === '1') });
  }),
);

router.post(
  '/items',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const input = readItem((req.body || {}) as Record<string, unknown>, true);
    sendOutcome(res, await createItemOnce(userId, input, idempotencyOf(req, 'POST /api/wealth/items', input)));
  }),
);

router.patch(
  '/items/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El bien') as string;
    const body = (req.body || {}) as Record<string, unknown>;
    if (body.archived !== undefined) {
      const archived = body.archived === true;
      sendOutcome(res, await archiveItemOnce(userId, id, archived, idempotencyOf(req, `PATCH /api/wealth/items/${id}`, { archived })));
      return;
    }
    const input = readItem(body, false);
    sendOutcome(res, await updateItemOnce(userId, id, input, idempotencyOf(req, `PATCH /api/wealth/items/${id}`, input)));
  }),
);

router.post(
  '/items/:id/valuations',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El bien') as string;
    const input = readValuation((req.body || {}) as Record<string, unknown>);
    sendOutcome(res, await addValuationOnce(userId, id, input, idempotencyOf(req, `POST /api/wealth/items/${id}/valuations`, input)));
  }),
);

router.post(
  '/items/:id/valuations/:vid/correct',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El bien') as string;
    const vid = asId(req.params.vid, 'La valoración') as string;
    const input = readValuation((req.body || {}) as Record<string, unknown>);
    sendOutcome(res, await correctValuationOnce(userId, id, vid, input, idempotencyOf(req, `POST /api/wealth/items/${id}/valuations/${vid}/correct`, input)));
  }),
);

router.post(
  '/items/:id/valuations/:vid/void',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El bien') as string;
    const vid = asId(req.params.vid, 'La valoración') as string;
    sendOutcome(res, await voidValuationOnce(userId, id, vid, idempotencyOf(req, `POST /api/wealth/items/${id}/valuations/${vid}/void`, {})));
  }),
);

export default router;
