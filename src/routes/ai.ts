/**
 * MACROFASE 04 — Balance Intelligence (API). Todo con el usuario autenticado (y el código de bloqueo si lo tiene): el
 * cliente nunca manda un identificador de usuario, ni elige modelo, ni envía instrucciones de sistema.
 *
 *   GET    /api/ai/status                      modo (apagado, demostración, real, sin configurar), plan, cuota, consentimiento
 *   GET    /api/ai/settings                    preferencias y consentimientos
 *   PATCH  /api/ai/settings                    cambiarlos (consentimiento, retención, avisos inteligentes, descubrimiento)
 *   GET    /api/ai/usage                       consumo propio (estimado frente a informado)
 *   GET    /api/ai/context                     resumen determinista de tus datos (sin IA, siempre disponible)
 *   POST   /api/ai/simulate                    simulación determinista (sin IA, no cambia nada)
 *   GET    /api/ai/conversations               conversaciones propias (recientes)
 *   GET    /api/ai/conversations/:id           una conversación
 *   DELETE /api/ai/conversations[/:id]         borrar una o todas
 *   POST   /api/ai/ask                         pregunta al asistente; respuesta en streaming (text/event-stream)
 *   GET    /api/ai/smart                       avisos inteligentes recientes (y por qué)
 *   GET    /api/ai/smart/preview               qué saldría ahora con tus ajustes (sin enviar nada)
 */
import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { AiSettings } from '../models/AiAccess.js';
import { AiUsage } from '../models/AiUsage.js';
import { publicConfig } from '../ai/config.js';
import { AiError, publicError } from '../ai/errors.js';
import { redact, untrusted } from '../ai/redact.js';
import type { AiErrorCode } from '../ai/types.js';
import { ask } from '../ai/assistant/loop.js';
import { guard } from '../ai/assistant/policy.js';
import { runTool, SnapshotCache } from '../ai/context/tools.js';
import { serverFinanceSource } from '../ai/context/source.js';
import { AiConversation, CONVERSATION_MAX_MESSAGES } from '../models/AiConversation.js';
import { SmartEvent } from '../models/SmartEvent.js';
import { previewSmart } from '../ai/smart/engine.js';
import { smartDeps } from '../ai/smart/runtime.js';
import { AUTOMATION_KINDS } from '../ai/auto/engine.js';
import { activeProviders, aiConfig, aiGateway, CONSENT_VERSION } from '../ai/runtime.js';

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
    consent: {
      granted: Boolean(doc?.consent?.granted && doc.consent.version === CONSENT_VERSION),
      at: doc?.consent?.at ?? null,
      version: CONSENT_VERSION,
      providers: ((doc?.consent as { providers?: string[] } | undefined)?.providers ?? []) as string[],
      /** Hay proveedores activos a los que no dio permiso: se le vuelve a pedir antes de usar sus datos con ellos. */
      needsRenewal: Boolean(doc?.consent?.granted) && activeProviders().some((id) => !((doc?.consent as { providers?: string[] } | undefined)?.providers ?? []).includes(id)),
    },
    includeShared: doc?.includeShared ?? true,
    retentionDays: doc?.retentionDays ?? 30,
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
    automation: {
      enabled: doc?.automation?.enabled ?? false,
      kinds: doc?.automation?.kinds ?? [...AUTOMATION_KINDS],
      frequency: (doc?.automation?.frequency === 'daily' ? 'daily' : 'weekly') as 'daily' | 'weekly',
      excludeCategories: doc?.automation?.excludeCategories ?? [],
      excludeMerchants: doc?.automation?.excludeMerchants ?? [],
    },
    summaries: {
      frequency: (doc?.summaries?.frequency ?? 'off') as 'off' | 'weekly' | 'monthly' | 'annual',
      enrich: doc?.summaries?.enrich ?? false,
      notify: doc?.summaries?.notify ?? true,
    },
  };
}

router.get('/status', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const gateway = aiGateway();
  const [status, plan] = await Promise.all([gateway.status(userId), gateway.userPlan(userId)]);
  // MACROFASE 05 (J): el cupo se enseña en porcentaje y consultas; los dólares internos no salen del servidor.
  const { remaining: _usd, ...visible } = status;
  res.json({ ...visible, remaining: { runs: plan.quota.runsLeft }, quota: plan.quota, config: publicConfig(aiConfig()), consentVersion: CONSENT_VERSION });
}));

/** MACROFASE 05 (J): tu plan de inteligencia (capacidades, cupo usado en %, renovación, lo no disponible y por qué). */
router.get('/plan', asyncRoute(async (req, res) => {
  res.json(await aiGateway().userPlan(owner(req as AuthRequest)));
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
    // MACROFASE 05 (I.5): el permiso cubre los proveedores que se le muestran ahora; uno nuevo requiere volver a darlo.
    set['consent.providers'] = body.consent ? activeProviders() : [];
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
  if (body.automation !== undefined) {
    const auto = (body.automation || {}) as Record<string, unknown>;
    if (auto.enabled !== undefined) set['automation.enabled'] = auto.enabled === true;
    if (auto.kinds !== undefined) {
      if (!Array.isArray(auto.kinds) || auto.kinds.some((item) => !(AUTOMATION_KINDS as readonly string[]).includes(String(item)))) throw new HttpError(400, 'Tipo de automatización no válido.');
      set['automation.kinds'] = [...new Set(auto.kinds.map(String))];
    }
    if (auto.frequency !== undefined) {
      if (auto.frequency !== 'daily' && auto.frequency !== 'weekly') throw new HttpError(400, 'Frecuencia no válida.');
      set['automation.frequency'] = auto.frequency;
    }
    for (const key of ['excludeCategories', 'excludeMerchants'] as const) {
      if (auto[key] === undefined) continue;
      const list = auto[key];
      if (!Array.isArray(list) || list.length > 50 || list.some((item) => typeof item !== 'string' || !item.trim() || item.length > 80)) throw new HttpError(400, 'Exclusiones no válidas (hasta 50, de 80 caracteres).');
      set[`automation.${key}`] = [...new Set(list.map((item) => untrusted(String(item), 80)))];
    }
  }
  if (body.summaries !== undefined) {
    const summaries = (body.summaries || {}) as Record<string, unknown>;
    if (summaries.frequency !== undefined) {
      if (!['off', 'weekly', 'monthly', 'annual'].includes(String(summaries.frequency))) throw new HttpError(400, 'Frecuencia de resúmenes no válida.');
      set['summaries.frequency'] = summaries.frequency;
    }
    if (summaries.enrich !== undefined) set['summaries.enrich'] = summaries.enrich === true;
    if (summaries.notify !== undefined) set['summaries.notify'] = summaries.notify === true;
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
  // MACROFASE 05 (J): consultas por función y cupo en porcentaje; sin dólares (costes internos, no un precio).
  const byFeature: Record<string, { runs: number }> = {};
  for (const row of real) {
    const entry = byFeature[row.feature] ?? { runs: 0 };
    entry.runs += 1;
    byFeature[row.feature] = entry;
  }
  const plan = await aiGateway().userPlan(userId);
  res.json({
    period: { from: since.toISOString().slice(0, 10), days: 30 },
    calls: real.length,
    demoCalls: rows.length - real.length,
    byFeature,
    quota: plan.quota,
    renews: plan.renews,
    remaining: { runs: plan.quota.runsLeft },
  });
}));

const perUser = (req: unknown) => (req as AuthRequest).userId || 'x';

/** Lo que Balance sabe sin IA: las mismas herramientas, sin modelo. Funciona aunque la inteligencia esté apagada. */
export const CONTEXT_TOOLS = ['overview', 'net_worth', 'liquidity', 'savings', 'budgets', 'goals', 'portfolio', 'upcoming'];

router.get('/context', rateLimit(30, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const settings = await settingsOf(userId);
  const ctx = { userId, includeShared: settings.includeShared, source: serverFinanceSource };
  const cache = new SnapshotCache();
  const results = [];
  for (const name of CONTEXT_TOOLS) {
    const outcome = await runTool(ctx, name, {}, cache);
    if (!outcome.ok) throw new HttpError(503, outcome.error || 'No se pudieron leer tus datos.');
    results.push(outcome.result);
  }
  res.json({ results });
}));

router.post('/simulate', rateLimit(60, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const settings = await settingsOf(userId);
  const outcome = await runTool({ userId, includeShared: settings.includeShared, source: serverFinanceSource }, 'simulate', req.body || {});
  if (!outcome.ok) throw new HttpError(400, outcome.error || 'Simulación no válida.');
  res.json(outcome.result);
}));

function validId(id: string) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Conversación no encontrada.');
  return new mongoose.Types.ObjectId(id);
}

router.get('/conversations', asyncRoute(async (req, res) => {
  const userId = new mongoose.Types.ObjectId(owner(req as AuthRequest));
  const rows = await AiConversation.find({ userId }).sort({ updatedAt: -1 }).limit(30).select('title updatedAt messages.role').lean();
  res.json({ conversations: rows.map((row) => ({ id: String(row._id), title: row.title, updatedAt: row.updatedAt, messages: (row.messages || []).length })) });
}));

router.get('/conversations/:id', asyncRoute(async (req, res) => {
  const userId = new mongoose.Types.ObjectId(owner(req as AuthRequest));
  const row = await AiConversation.findOne({ _id: validId(String(req.params.id)), userId }).lean();
  if (!row) throw new HttpError(404, 'Conversación no encontrada.');
  res.json({ id: String(row._id), title: row.title, updatedAt: row.updatedAt, expiresAt: row.expiresAt, messages: row.messages });
}));

router.delete('/conversations/:id', asyncRoute(async (req, res) => {
  const userId = new mongoose.Types.ObjectId(owner(req as AuthRequest));
  const out = await AiConversation.deleteOne({ _id: validId(String(req.params.id)), userId });
  if (!out.deletedCount) throw new HttpError(404, 'Conversación no encontrada.');
  res.json({ ok: true });
}));

router.delete('/conversations', asyncRoute(async (req, res) => {
  const userId = new mongoose.Types.ObjectId(owner(req as AuthRequest));
  const out = await AiConversation.deleteMany({ userId });
  res.json({ ok: true, deleted: out.deletedCount });
}));

/**
 * Pregunta al asistente. Antes de abrir el streaming se comprueba todo lo que puede fallar sin coste (pregunta,
 * conversación propia, disponibilidad, consentimiento); después, cada evento sale como `event: …` + `data: JSON`.
 * Si el cliente cierra la conexión, la consulta al proveedor se cancela.
 */
router.post('/ask', rateLimit(20, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const body = (req.body || {}) as Record<string, unknown>;
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 1000) throw new HttpError(400, 'Escribe una pregunta (máximo 1000 caracteres).');
  const conversationId = body.conversationId == null || body.conversationId === '' ? null : validId(String(body.conversationId));
  const settings = await settingsOf(userId);
  const conversation = conversationId ? await AiConversation.findOne({ _id: conversationId, userId: new mongoose.Types.ObjectId(userId) }).lean() : null;
  if (conversationId && !conversation) throw new HttpError(404, 'Conversación no encontrada.');
  const gateway = aiGateway();
  const status = await gateway.status(userId);
  if (!guard(question)) {
    const reason = status.feature.assistant.reason as AiErrorCode | null;
    if (reason) return sendAiError(res, new AiError(reason));
    if (status.mode === 'live' && !status.consent) return sendAiError(res, new AiError('no_consent'));
  }
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  const send = (event: string, data: unknown) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  send('meta', { mode: status.mode, demo: status.mode === 'demo' });
  try {
    const history = (conversation?.messages || [])
      .filter((message) => message.kind === 'question' || message.kind === 'answer')
      .map((message) => ({ role: message.role as 'user' | 'assistant', text: message.text }));
    const result = await ask({
      gateway, userId, question, history, includeShared: settings.includeShared, source: serverFinanceSource,
      limits: { maxToolRounds: aiConfig().limits.maxToolRounds, maxToolCalls: aiConfig().limits.maxToolCalls },
      signal: controller.signal,
      onEvent: (event) => send(event.type, event),
    });
    const at = new Date();
    const answer = {
      role: 'assistant' as const, text: (result.text || 'Sin respuesta.').slice(0, 8000), at, kind: result.kind,
      sources: result.sources, ungrounded: result.ungrounded, demo: result.demo,
    };
    let id: string | null = conversationId ? String(conversationId) : null;
    if (settings.retentionDays > 0) {
      const asked = { role: 'user' as const, text: redact(question).text, at, kind: 'question' as const };
      const expiresAt = new Date(at.getTime() + settings.retentionDays * 86_400_000);
      if (conversationId) {
        await AiConversation.updateOne({ _id: conversationId, userId: new mongoose.Types.ObjectId(userId) }, { $push: { messages: { $each: [asked, answer], $slice: -CONVERSATION_MAX_MESSAGES } }, $set: { expiresAt } });
      } else {
        const created = await AiConversation.create({ userId: new mongoose.Types.ObjectId(userId), title: untrusted(redact(question).text, 60), messages: [asked, answer], expiresAt });
        id = String(created._id);
      }
    }
    send('done', { conversationId: id, saved: settings.retentionDays > 0, message: answer, suggestions: result.suggestions, limited: result.limited });
  } catch (error) {
    const body = publicError(error);
    send('error', { code: body.code, message: body.message });
  } finally {
    if (!res.writableEnded) res.end();
  }
}));

router.get('/smart', asyncRoute(async (req, res) => {
  const userId = new mongoose.Types.ObjectId(owner(req as AuthRequest));
  const rows = await SmartEvent.find({ userId, status: 'sent' }).sort({ at: -1 }).limit(30).select('category title body enriched at').lean();
  res.json({ events: rows.map((row) => ({ category: row.category, title: row.title, body: row.body, enriched: row.enriched, at: row.at })) });
}));

router.get('/smart/preview', rateLimit(20, 60_000, perUser), asyncRoute(async (req, res) => {
  res.json(await previewSmart(owner(req as AuthRequest), smartDeps()));
}));

export default router;
