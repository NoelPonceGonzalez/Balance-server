import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { reconcileUser } from '../services/reconciliation.js';

/** 3.I: informe de reconciliación del propio usuario. Solo lectura (GET); no corrige nada. */
const router = Router();
router.use(authenticateToken);
router.use(requireGate);

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const userId = (req as AuthRequest).userId;
    if (!userId) throw new HttpError(401, 'Inicia sesión.');
    res.json(await reconcileUser(userId));
  }),
);

export default router;
