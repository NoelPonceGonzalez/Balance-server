/**
 * MACROFASE 04 (E) — Inteligencia de inversión (API). Determinista y disponible sin IA; la IA solo explica.
 *
 *   GET  /api/ai/invest/profile         perfil declarado (lo que escribes) y observado (lo que dicen tus datos)
 *   PUT  /api/ai/invest/profile         guardar el perfil declarado
 *   GET  /api/ai/invest/analysis        composición, concentración, riesgo histórico, escenarios, observaciones
 *   POST /api/ai/invest/explain         explicación opcional con IA de una observación (con comprobaciones)
 *   GET  /api/ai/invest/discovery       educación por tipo de activo (requiere consentimiento de descubrimiento)
 *
 * Nunca recomendaciones personalizadas de comprar, vender o mantener (ver ai/invest/regulatory.ts).
 */
import { Router } from 'express';
import mongoose from 'mongoose';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError, rateLimit } from '../http.js';
import { InsightRecord, InvestorProfile } from '../models/AiInvest.js';
import { serverFinanceSource } from '../ai/context/source.js';
import { analyzePortfolio, observations, scenarios, type DeclaredProfile, type RiskHistory } from '../ai/invest/analytics.js';
import { DISCOVERY_NOTE, discoveryCards } from '../ai/invest/discovery.js';
import { deterministicExplanation, explainObservation } from '../ai/invest/explain.js';
import { evaluate, snapshotsFor, type InsightSnapshot } from '../ai/invest/history.js';
import { REGULATED_RECOMMENDATIONS_ENABLED, REGULATORY_NOTE } from '../ai/invest/regulatory.js';
import { aiGateway } from '../ai/runtime.js';
import { AiError } from '../ai/errors.js';
import { owner, sendAiError, settingsOf } from './ai.js';
import { investmentsAnalysis } from '../services/investments.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);
const perUser = (req: unknown) => (req as AuthRequest).userId || 'x';

const RISK = ['low', 'medium', 'high'];
const EXPERIENCE = ['none', 'basic', 'advanced'];
const OBJECTIVES = ['preserve', 'income', 'growth', 'retirement', 'home', 'education', 'other'];
const EXCLUSIONS = ['crypto', 'stock', 'etf', 'bonds', 'money-market', 'cash'];

async function declared(userId: string) {
  const doc = await InvestorProfile.findOne({ userId: new mongoose.Types.ObjectId(userId) }).lean();
  return {
    horizonYears: doc?.horizonYears ?? null,
    risk: (doc?.risk ?? null) as DeclaredProfile['risk'],
    experience: (doc?.experience ?? null) as DeclaredProfile['experience'],
    objectives: doc?.objectives ?? [],
    liquidityNeeds: doc?.liquidityNeeds ?? null,
    exclusions: doc?.exclusions ?? [],
    updatedAt: doc?.updatedAt ?? null,
  };
}

async function riskOf(userId: string): Promise<RiskHistory | null> {
  try {
    const out = await investmentsAnalysis(userId, 365);
    return { volatility: out.volatility, maxDrawdown: out.maxDrawdown, twrAnnual: out.twr.annual, twrStatus: out.twr.status, days: out.counts.days };
  } catch {
    return null;
  }
}

async function analysisOf(userId: string) {
  const settings = await settingsOf(userId);
  const [snap, risk, profile] = await Promise.all([serverFinanceSource.load(userId), riskOf(userId), declared(userId)]);
  const analytics = analyzePortfolio(snap, risk);
  const notes = observations(snap, analytics, profile);
  return { settings, snap, analytics, notes, profile };
}

router.get('/profile', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const snap = await serverFinanceSource.load(userId);
  const analytics = analyzePortfolio(snap, null);
  res.json({
    declared: await declared(userId),
    observed: {
      note: 'Calculado con tus datos de Balance; no es una valoración de tu persona.',
      positions: analytics.positions,
      cryptoShare: analytics.cryptoShare,
      nonEurShare: analytics.nonEurShare,
      top1Share: analytics.top1?.share ?? null,
      shareOfNetWorth: analytics.shareOfNetWorth,
    },
  });
}));

router.put('/profile', rateLimit(30, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const body = (req.body || {}) as Record<string, unknown>;
  const set: Record<string, unknown> = {};
  if (body.horizonYears !== undefined) {
    const years = body.horizonYears === null ? null : Number(body.horizonYears);
    if (years !== null && (!Number.isInteger(years) || years < 0 || years > 60)) throw new HttpError(400, 'Horizonte entre 0 y 60 años.');
    set.horizonYears = years;
  }
  for (const [key, allowed] of [['risk', RISK], ['experience', EXPERIENCE], ['liquidityNeeds', RISK]] as const) {
    if (body[key] === undefined) continue;
    if (body[key] !== null && !allowed.includes(String(body[key]))) throw new HttpError(400, 'Valor no válido.');
    set[key] = body[key];
  }
  for (const [key, allowed] of [['objectives', OBJECTIVES], ['exclusions', EXCLUSIONS]] as const) {
    if (body[key] === undefined) continue;
    if (!Array.isArray(body[key]) || (body[key] as unknown[]).some((item) => !allowed.includes(String(item)))) throw new HttpError(400, 'Valor no válido.');
    set[key] = [...new Set((body[key] as unknown[]).map(String))];
  }
  if (!Object.keys(set).length) throw new HttpError(400, 'No hay nada que cambiar.');
  await InvestorProfile.updateOne({ userId: new mongoose.Types.ObjectId(userId) }, { $set: set }, { upsert: true });
  res.json({ declared: await declared(userId) });
}));

router.get('/analysis', rateLimit(30, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const { analytics, notes, snap } = await analysisOf(userId);
  // Evidencia: una foto mínima por tipo y día (cifras, sin textos ni nombres).
  const uid = new mongoose.Types.ObjectId(userId);
  for (const row of snapshotsFor(notes, analytics)) {
    await InsightRecord.updateOne({ userId: uid, kind: row.kind, day: row.day }, { $setOnInsert: { metrics: row.metrics, rulesVersion: row.rulesVersion } }, { upsert: true }).catch(() => undefined);
  }
  const history = (await InsightRecord.find({ userId: uid }).sort({ day: 1 }).limit(500).select('kind day metrics rulesVersion').lean()) as unknown as InsightSnapshot[];
  res.json({
    asOf: snap.meta.asOf,
    analytics,
    scenarios: scenarios(snap),
    observations: notes,
    evolution: evaluate(history, analytics),
    regulatory: { recommendations: REGULATED_RECOMMENDATIONS_ENABLED, note: REGULATORY_NOTE },
  });
}));

router.post('/explain', rateLimit(20, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const id = String((req.body || {}).id || '');
  const { notes, settings } = await analysisOf(userId);
  const row = notes.find((item) => item.id === id);
  if (!row) throw new HttpError(404, 'Esa observación ya no aplica.');
  const gateway = aiGateway();
  const status = await gateway.status(userId);
  const reason = status.feature['investment-insight'].reason;
  if (reason || status.mode !== 'live') {
    res.json({ text: deterministicExplanation(row), source: 'rules', reason: status.mode === 'demo' ? 'Modo demostración: explicación hecha con reglas, sin modelo' : 'Inteligencia no disponible: explicación hecha con reglas', demo: status.mode === 'demo' });
    return;
  }
  if (!settings.consent.granted) { sendAiError(res, new AiError('no_consent')); return; }
  try {
    res.json(await explainObservation(gateway, userId, row, AbortSignal.timeout(20_000)));
  } catch (error) {
    sendAiError(res, error);
  }
}));

router.get('/discovery', rateLimit(30, 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const settings = await settingsOf(userId);
  if (!settings.discovery.granted) {
    res.status(403).json({ error: 'El descubrimiento necesita tu permiso específico (Inteligencia › Ajustes).', code: 'no_discovery_consent' });
    return;
  }
  const snap = await serverFinanceSource.load(userId);
  res.json({ cards: discoveryCards(analyzePortfolio(snap, null)), note: DISCOVERY_NOTE, instruments: { available: false, reason: 'Instrumentos concretos: pendiente de datos con licencia y de revisión regulatoria.' } });
}));

export default router;
