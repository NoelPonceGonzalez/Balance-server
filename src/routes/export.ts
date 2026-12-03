import { Router } from 'express';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { Extra } from '../models/Extra.js';
import { Plan } from '../models/Plan.js';
import { Snapshot } from '../models/Snapshot.js';
import { User } from '../models/User.js';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, concurrencyLimit, HttpError, rateLimit } from '../http.js';
import { buildPersonalExport } from '../services/personal-export.js';

const router = Router();

// MACROFASE 06 (E): una exportación completa es cara; nadie necesita más de unas pocas por hora ni dos a la vez.
const perUser = (req: unknown) => `export:${(req as AuthRequest).userId || 'x'}`;
const exportLimits = [rateLimit(20, 60 * 60 * 1000, perUser, 'Has pedido muchas exportaciones. Espera un rato.'), concurrencyLimit(1, 4, perUser)];

router.get(
  '/',
  authenticateToken,
  requireGate,
  ...exportLimits,
  asyncRoute(async (req, res) => {
    const userId = (req as AuthRequest).userId;
    const user = await User.findById(userId).select('name email theme timezone');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    const [accounts, holdings, movements, plans, snapshots, extras] = await Promise.all([
      Account.find({ userId }).lean(),
      Holding.find({ userId }).lean(),
      Movement.find({ userId }).lean(),
      Plan.find({ userId }).lean(),
      Snapshot.find({ userId }).lean(),
      Extra.find({ userId }).lean(),
    ]);
    res.json({
      exportedAt: new Date().toISOString(),
      user,
      accounts,
      holdings,
      movements,
      plans,
      snapshots,
      extras,
    });
  }),
);

/** MACROFASE 06 (J.3): exportación personal completa (portabilidad). Mismos límites que la copia. */
router.get(
  '/personal',
  authenticateToken,
  requireGate,
  ...exportLimits,
  asyncRoute(async (req, res) => {
    const userId = (req as AuthRequest).userId;
    if (!userId) throw new HttpError(401, 'La sesión no es válida.');
    res.setHeader('Content-Disposition', 'attachment; filename="balance-mis-datos.json"');
    res.json(await buildPersonalExport(userId));
  }),
);

export default router;
