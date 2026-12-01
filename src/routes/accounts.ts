import { Router } from 'express';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asClass, asCurrency, asId, asKind, asMoney, asRate, asSections, asText, asTracking } from '../validate.js';
import { recordSnapshot } from '../services/ledger.js';
import { createAccountOnce, createSplitOnce, editAccountOnce } from '../services/accounts.js';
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
    const accounts = await Account.find({ userId: owner(req as AuthRequest) }).sort({ archived: 1, name: 1 });
    res.json({ accounts });
  }),
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const currency = asCurrency(req.body?.currency || 'EUR');
    const draft = {
      name: asText(req.body?.name, 'El nombre', 80),
      platform: asText(req.body?.platform, 'La plataforma', 80),
      kind: asKind(req.body?.kind),
      tracking: asTracking(req.body?.tracking),
      currency,
      balance: asMoney(req.body?.balance ?? 0, 'El saldo', true),
      eurPerUnit: asRate(req.body?.eurPerUnit, currency),
      notes: asText(req.body?.notes, 'Las notas', 2000, false),
      publicAddress: asText(req.body?.publicAddress, 'La dirección', 200, false),
    };
    sendOutcome(res, await createAccountOnce(userId, draft, idempotencyOf(req, 'POST /api/accounts', draft)));
  }),
);

router.post(
  '/split',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const platform = asText(req.body?.platform, 'El sitio', 80);
    const name = asText(req.body?.name || platform, 'El nombre', 80);
    const kind = asKind(req.body?.kind || 'broker');
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const lines = rawLines.map((item: unknown) => {
      const row = item as Record<string, unknown>;
      return {
        name: asText(row.name, 'El nombre de la inversión', 80),
        assetClass: asClass(row.assetClass),
        amount: asMoney(row.amount, 'El importe'),
      };
    });
    const liquid = asMoney(req.body?.liquid ?? 0, 'El líquido', true);
    if (liquid === 0 && lines.length === 0) throw new HttpError(400, 'Pon el líquido o alguna inversión.');
    const tracking = lines.length > 0 ? 'positions' : asTracking(req.body?.tracking || 'balance');
    const draft = { name, platform, kind, tracking, liquid, lines };
    sendOutcome(res, await createSplitOnce(userId, draft, idempotencyOf(req, 'POST /api/accounts/split', draft)));
  }),
);

router.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'La cuenta') as string;
    const current = await Account.findOne({ _id: id, userId }).select('currency eurPerUnit').lean();
    if (!current) throw new HttpError(404, 'Esa cuenta no existe.');
    const fields: Record<string, unknown> = {};
    if (req.body?.name != null) fields.name = asText(req.body.name, 'El nombre', 80);
    if (req.body?.platform != null) fields.platform = asText(req.body.platform, 'La plataforma', 80);
    if (req.body?.kind != null) fields.kind = asKind(req.body.kind);
    if (req.body?.tracking != null) fields.tracking = asTracking(req.body.tracking);
    if (req.body?.currency != null) fields.currency = asCurrency(req.body.currency);
    if (req.body?.eurPerUnit != null || req.body?.currency != null) {
      fields.eurPerUnit = asRate(req.body?.eurPerUnit ?? current.eurPerUnit, (fields.currency as string | undefined) ?? current.currency);
    }
    if (req.body?.notes != null) fields.notes = asText(req.body.notes, 'Las notas', 2000, false);
    if (req.body?.publicAddress != null) fields.publicAddress = asText(req.body.publicAddress, 'La dirección', 200, false);
    if (req.body?.archived != null) fields.archived = Boolean(req.body.archived);
    if (req.body?.sections != null) fields.sections = asSections(req.body.sections);
    // RF3: el saldo ya no se sobrescribe: se corrige a través del libro (ajuste), en la misma transacción.
    const balance = req.body?.balance != null ? asMoney(req.body.balance, 'El saldo', true) : undefined;
    const changes = { fields, ...(balance != null ? { balance } : {}) };
    sendOutcome(res, await editAccountOnce(userId, id, changes, idempotencyOf(req, `PATCH /api/accounts/${id}`, changes)));
  }),
);

router.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'La cuenta');
    const [movements, holdings] = await Promise.all([
      Movement.countDocuments({ userId, $or: [{ accountId: id }, { counterAccountId: id }] }),
      Holding.countDocuments({ userId, accountId: id }),
    ]);
    if (movements || holdings) {
      throw new HttpError(400, 'Esta cuenta tiene activos o movimientos. Archívala para quitarla del patrimonio sin borrar el historial.');
    }
    const deleted = await Account.findOneAndDelete({ _id: id, userId });
    if (!deleted) throw new HttpError(404, 'Esa cuenta no existe.');
    await recordSnapshot(userId);
    res.json({ ok: true });
  }),
);

export default router;
