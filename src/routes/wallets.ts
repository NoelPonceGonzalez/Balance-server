import { Router } from 'express';
import { Wallet } from '../models/Wallet.js';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asDay, asId, asMoney, asPicture, asText } from '../validate.js';
import { walletSeries } from '../services/wallet-series.js';
import { Account } from '../models/Account.js';
import { idempotencyOf, idempotentTransaction, sendOutcome } from '../services/idempotency.js';
import { importWallet, readImportPlan } from '../services/wallet-import.js';
import { syncInvestPlans } from '../services/invest-watch.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

function owner(req: AuthRequest) {
  return req.userId as string;
}

function readEntry(body: Record<string, unknown>) {
  const direction: 'in' | 'out' | null = body.direction === 'out' ? 'out' : body.direction === 'in' ? 'in' : null;
  if (!direction) throw new HttpError(400, 'El apunte tiene que entrar o salir.');
  return {
    name: asText(body.name, 'El concepto', 80),
    amount: asMoney(body.amount, 'El importe'),
    date: asDay(body.date, 'La fecha'),
    direction,
    origin: asText(body.origin, direction === 'in' ? 'De dónde entra' : 'A dónde va', 80, false),
    image: asPicture(body.image),
  };
}

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const wallets = await Wallet.find({ userId: owner(req as AuthRequest) }).sort({ createdAt: 1 });
    res.json({ wallets });
  }),
);

/** RF2 (3.E): captura de cartera revisada, aplicada entera o nada, una sola vez. */
router.post(
  '/import',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = readImportPlan((req.body || {}) as Record<string, unknown>);
    const outcome = await importWallet(userId, plan, idempotencyOf(req, 'POST /api/wallets/import', plan));
    await syncInvestPlans(userId);
    sendOutcome(res, outcome);
  }),
);

router.get(
  '/series',
  asyncRoute(async (req, res) => {
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : '';
    const group = asText(req.query.group, 'El apartado', 40);
    const holdingId = typeof req.query.holdingId === 'string' ? req.query.holdingId : '';
    const points = await walletSeries(owner(req as AuthRequest), accountId, group, holdingId);
    res.json({ points });
  }),
);

router.post(
  '/:accountId/entries',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const accountId = asId(req.params.accountId, 'La cartera') as string;
    const name = asText(req.body?.accountName, 'La cartera', 80, false) || 'Cartera';
    const entry = readEntry(req.body || {});
    // B027: un apunte suma o resta al efectivo que se enseña. Con clave, un reintento no lo apunta dos veces;
    // y solo en una cuenta propia (antes se aceptaba cualquier id).
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/wallets/${accountId}/entries`, { name, entry }), 201, async (session) => {
      const owned = await Account.exists({ _id: accountId, userId }).session(session);
      if (!owned) throw new HttpError(404, 'Esa cuenta no existe.');
      let wallet = await Wallet.findOne({ userId, accountId }).session(session);
      if (!wallet) [wallet] = await Wallet.create([{ userId, accountId, name, openingBalance: 0, entries: [] }], { session });
      wallet.entries.push(entry);
      await wallet.save({ session });
      return { wallet: wallet.toObject() };
    });
    sendOutcome(res, outcome);
  }),
);

router.patch(
  '/:accountId/entries/:entryId',
  asyncRoute(async (req, res) => {
    const wallet = await Wallet.findOne({ userId: owner(req as AuthRequest), accountId: asId(req.params.accountId, 'La cartera') });
    const entry = wallet?.entries.id(String(req.params.entryId));
    if (!wallet || !entry) throw new HttpError(404, 'Ese apunte no existe.');
    const next = readEntry(req.body || {});
    entry.name = next.name;
    entry.amount = next.amount;
    entry.date = next.date;
    entry.direction = next.direction;
    entry.origin = next.origin;
    entry.image = next.image;
    await wallet.save();
    res.json({ wallet });
  }),
);

router.delete(
  '/:accountId/entries/:entryId',
  asyncRoute(async (req, res) => {
    const wallet = await Wallet.findOne({ userId: owner(req as AuthRequest), accountId: asId(req.params.accountId, 'La cartera') });
    const entry = wallet?.entries.id(String(req.params.entryId));
    if (!wallet || !entry) throw new HttpError(404, 'Ese apunte no existe.');
    entry.deleteOne();
    await wallet.save();
    res.json({ wallet });
  }),
);

export default router;
