import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute } from '../http.js';
import { cancelLimitOrder, createLimitOrderOnce, listLimitOrders, readLimitOrder, undoLimitExecution } from '../services/limit-orders.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const orders = await listLimitOrders(owner(req as AuthRequest));
    res.json({ orders });
  }),
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const draft = readLimitOrder(req.body || {});
    const outcome = await createLimitOrderOnce(owner(req as AuthRequest), draft, idempotencyOf(req, 'POST /api/limits', draft));
    sendOutcome(res, outcome);
  }),
);

router.post(
  '/:id/cancel',
  asyncRoute(async (req, res) => {
    const order = await cancelLimitOrder(owner(req as AuthRequest), req.params.id);
    res.json({ order });
  }),
);

router.post(
  '/:id/undo',
  asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    sendOutcome(res, await undoLimitExecution(owner(req as AuthRequest), id, idempotencyOf(req, `POST /api/limits/${id}/undo`, {})));
  }),
);

export default router;
