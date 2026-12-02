/**
 * MACROFASE 04 — Balance Intelligence (API). Todo con el usuario autenticado (y el código de bloqueo si lo tiene): el
 * cliente nunca manda un identificador de usuario, ni elige modelo, ni envía instrucciones de sistema.
 *
 *   GET    /api/ai/status                      modo (apagado, demostración, real, sin configurar), plan, cuota, consentimiento
 *   GET    /api/ai/settings                    preferencias y consentimientos
 *   PATCH  /api/ai/settings                    cambiarlos (consentimiento, retención, avisos inteligentes, descubrimiento)
 *   GET    /api/ai/usage                       consumo propio (estimado frente a informado)
 *   (bloque C) conversaciones, mensajes con streaming y simulaciones
 */
import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { AiSettings } from '../models/AiAccess.js';
import { AiUsage } from '../models/AiUsage.js';
import { publicConfig } from '../ai/config.js';
import { publicError } from '../ai/errors.js';
import { aiConfig, aiGateway, CONSENT_VERSION } from '../ai/runtime.js';
import { MICRO } from '../ai/cost.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

export function owner(req: AuthRequest) {
  return req.userId as string;
}

export function sendAiError(res: Response, error: unknown) {
  const body = publicError(error);
  res.status(body.status).json({ error: body.message, code: body.code });
}

const SMART_CATEGORIES = ['goals', 'budgets', 'liquidity', 'concentration', 'upcoming', 'income', 'savings'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function settingsOf(userId: string) {
  const doc = await AiSettings.findOne({ userId }).lean();
  return {
    consent: { granted: Boolean(doc?.consent?.granted && doc.consent.version === CONSENT_VERSION), at: doc?.consent?.at ?? null, version: CONSENT_VERSION },
    includeShared: doc?.includeShared ?? true,
    retentionDays: doc?.retentionDays ?? 90,
    smart: {
      enabled: doc?.smart?.enabled ?? false,
      categories: doc?.smart?.categories ?? SMART_CATEGORIES,
      maxPerDay: doc?.smart?.maxPerDay ?? 2,
      quietFrom: doc?.smart?.quietFrom ?? '22:00',
      quietTo: doc?.smart?.quietTo ?? '08:00',
      digest: doc?.smart?.digest ?? false,
      cooldownHours: doc?.smart?.cooldownHours ?? 72,
      enrich: doc?.smart?.enrich ?? false,
    },
    discovery: { granted: doc?.discovery?.granted ?? false, at: doc?.discovery?.at ?? null },
  };
}

router.get('/status', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const status = await aiGateway().status(userId);
  res.json({ ...status, config: publicConfig(aiConfig()), consentVersion: CONSENT_VERSION });
}));

router.get('/settings', asyncRoute(async (req, res) => {
  res.json(await settingsOf(owner(req as AuthRequest)));
}));

router.patch('/settings', rateLimit(30, 60_000, (req) => (req as AuthRequest).userId || req.ip || 'x'), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const body = (req.body || {}) as Record<string, unknown>;
  const set: Record<string, unknown> = {};
  if (body.consent !== undefined) {
    if (typeof body.consent !== 'boolean') throw new HttpError(400, 'El consentimiento tiene que ser sí o no.');
    set['consent.granted'] = body.consent;
    set['consent.at'] = new Date();
    set['consent.version'] = CONSENT_VERSION;
  }
  if (body.includeShared !== undefined) set.includeShared = body.includeShared === true;
  if (body.retentionDays !== undefined) {
    const days = Number(body.retentionDays);
    if (![0, 7, 30, 90, 365].includes(days)) throw new HttpError(400, 'La retención tiene que ser 0, 7, 30, 90 o 365 días.');
    set.retentionDays = days;
  }
  if (body.smart !== undefined) {
    const smart = (body.smart || {}) as Record<string, unknown>;
    if (smart.enabled !== undefined) set['smart.enabled'] = smart.enabled === true;
    if (smart.categories !== undefined) {
      if (!Array.isArray(smart.categories) || smart.categories.some((item) => !SMART_CATEGORIES.includes(String(item)))) throw new HttpError(400, 'Categoría de aviso no válida.');
      set['smart.categories'] = [...new Set(smart.categories.map(String))];
    }
    if (smart.maxPerDay !== undefined) {
      const max = Number(smart.maxPerDay);
      if (!Number.isInteger(max) || max < 0 || max > 10) throw new HttpError(400, 'Máximo diario entre 0 y 10.');
      set['smart.maxPerDay'] = max;
    }
    for (const key of ['quietFrom', 'quietTo'] as const) {
      if (smart[key] !== undefined) {
        if (typeof smart[key] !== 'string' || !TIME.test(smart[key] as string)) throw new HttpError(400, 'Hora no válida (HH:MM).');
        set[`smart.${key}`] = smart[key];
      }
    }
    if (smart.digest !== undefined) set['smart.digest'] = smart.digest === true;
    if (smart.enrich !== undefined) set['smart.enrich'] = smart.enrich === true;
    if (smart.cooldownHours !== undefined) {
      const hours = Number(smart.cooldownHours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new HttpError(400, 'Espera entre avisos no válida.');
      set['smart.cooldownHours'] = hours;
    }
  }
  if (body.discovery !== undefined) {
    if (typeof body.discovery !== 'boolean') throw new HttpError(400, 'El consentimiento de descubrimiento tiene que ser sí o no.');
    set['discovery.granted'] = body.discovery;
    set['discovery.at'] = new Date();
  }
  if (!Object.keys(set).length) throw new HttpError(400, 'No hay nada que cambiar.');
  await AiSettings.updateOne({ userId: new mongoose.Types.ObjectId(userId) }, { $set: set }, { upsert: true });
  res.json(await settingsOf(userId));
}));

/** Consumo propio de los últimos 30 días. Lo de demostración va aparte y no cuenta como coste. */
router.get('/usage', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const since = new Date(Date.now() - 30 * 86_400_000);
  const rows = await AiUsage.find({ userId: new mongoose.Types.ObjectId(userId), at: { $gte: since } }).select('feature estimatedMicro reportedMicro demo status inputTokens outputTokens at').lean();
  const real = rows.filter((row) => !row.demo);
  const byFeature: Record<string, { runs: number; usd: number }> = {};
  for (const row of real) {
    const entry = byFeature[row.feature] ?? { runs: 0, usd: 0 };
    entry.runs += 1;
    entry.usd += (row.reportedMicro ?? row.estimatedMicro ?? 0) / MICRO;
    byFeature[row.feature] = entry;
  }
  const status = await aiGateway().status(userId);
  res.json({
    period: { from: since.toISOString().slice(0, 10), days: 30 },
    calls: real.length,
    demoCalls: rows.length - real.length,
    estimatedUsd: real.reduce((sum, row) => sum + (row.estimatedMicro ?? 0), 0) / MICRO,
    reportedUsd: real.some((row) => row.reportedMicro != null) ? real.reduce((sum, row) => sum + (row.reportedMicro ?? 0), 0) / MICRO : null,
    tokens: { input: real.reduce((sum, row) => sum + row.inputTokens, 0), output: real.reduce((sum, row) => sum + row.outputTokens, 0) },
    byFeature,
    remaining: status.remaining,
    note: 'Coste estimado con los precios públicos del catálogo; el proveedor no informa el coste en cada respuesta.',
  });
}));

export default router;
