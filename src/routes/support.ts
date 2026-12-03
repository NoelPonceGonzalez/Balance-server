/**
 * MACROFASE 08 (K) — Soporte: consultas propias. Solo lo que el usuario escribe más la versión y la plataforma
 * (que puede quitar). Nunca se adjuntan movimientos, saldos, patrimonio, tokens, conversaciones de IA ni fotos.
 */
import { Router } from 'express';
import mongoose from 'mongoose';
import { authenticateToken, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { SupportTicket } from '../models/Commerce.js';
import { trackEvent } from '../services/analytics.js';
import { cleanTicketText, TICKET_CATEGORIES } from '../commerce/support.js';

const router = Router();
router.use(authenticateToken);
const owner = (req: AuthRequest) => req.userId as string;
const perUser = (req: AuthRequest) => `support:${req.userId}`;

const VIEW = 'category subject body version platform status replies createdAt updatedAt';

router.get('/tickets', asyncRoute(async (req, res) => {
  const rows = await SupportTicket.find({ userId: owner(req as AuthRequest) }).sort({ updatedAt: -1 }).limit(50).select(VIEW).lean();
  res.json({ tickets: rows });
}));

router.post('/tickets', rateLimit(10, 24 * 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const body = (req.body || {}) as Record<string, unknown>;
  const category = String(body.category || '');
  if (!(TICKET_CATEGORIES as readonly string[]).includes(category)) throw new HttpError(400, 'Elige el tipo de consulta.');
  const subject = cleanTicketText(body.subject, 120);
  const text = cleanTicketText(body.body, 4000);
  if (subject.length < 3) throw new HttpError(400, 'Escribe un asunto.');
  if (text.length < 10) throw new HttpError(400, 'Cuéntanos un poco más (al menos 10 caracteres).');
  const doc = await SupportTicket.create({
    userId, category, subject, body: text,
    version: cleanTicketText(body.version, 40), platform: cleanTicketText(body.platform, 40),
    priority: category === 'error' || category === 'suscripcion' ? 'high' : 'normal',
  });
  void trackEvent(userId, 'feedback_sent', { category });
  res.status(201).json({ id: String(doc._id) });
}));

router.get('/tickets/:id', asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No existe.');
  const doc = await SupportTicket.findOne({ _id: id, userId: owner(req as AuthRequest) }).select(VIEW).lean();
  if (!doc) throw new HttpError(404, 'No existe.');
  res.json({ ticket: doc });
}));

router.post('/tickets/:id/reply', rateLimit(30, 24 * 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No existe.');
  const text = cleanTicketText((req.body as Record<string, unknown> | undefined)?.body, 4000);
  if (text.length < 2) throw new HttpError(400, 'Escribe tu respuesta.');
  const result = await SupportTicket.updateOne({ _id: id, userId: owner(req as AuthRequest), status: { $ne: 'closed' } }, { $push: { replies: { from: 'user', body: text, at: new Date() } }, $set: { status: 'open' } });
  if (!result.matchedCount) throw new HttpError(404, 'No existe o ya está cerrada.');
  res.json({ ok: true });
}));

router.post('/tickets/:id/close', asyncRoute(async (req, res) => {
  const id = String(req.params.id);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'No existe.');
  await SupportTicket.updateOne({ _id: id, userId: owner(req as AuthRequest) }, { $set: { status: 'closed' } });
  res.json({ ok: true });
}));

export default router;
