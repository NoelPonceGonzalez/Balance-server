import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { investmentsAnalysis, investmentsContract } from '../services/investments.js';
import { requireFeature } from '../services/commerce.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

/** 5.B — Resultado, rentabilidad y composición de las inversiones del usuario (solo lectura). */
router.get(
  '/',
  asyncRoute(async (req, res) => {
    res.json(await investmentsContract((req as AuthRequest).userId as string));
  }),
);

/** Análisis avanzado bajo demanda: TWR, volatilidad histórica y caída máxima. */
router.get(
  '/analysis',
  requireFeature('investments.analysis'),
  asyncRoute(async (req, res) => {
    const days = Number(req.query.days ?? 365);
    if (!Number.isFinite(days)) throw new HttpError(400, 'El periodo no es válido.');
    res.json(await investmentsAnalysis((req as AuthRequest).userId as string, days));
  }),
);

export default router;
