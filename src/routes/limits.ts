import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute } from '../http.js';
import { cancelLimitOrder, createLimitOrder, listLimitOrders } from '../services/limit-orders.js';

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
    const order = await createLimitOrder(owner(req as AuthRequest), req.body || {});
    res.status(201).json({ order });
  }),
);

router.post(
  '/:id/cancel',
  asyncRoute(async (req, res) => {
    const order = await cancelLimitOrder(owner(req as AuthRequest), req.params.id);
    res.json({ order });
  }),
);

export default router;
