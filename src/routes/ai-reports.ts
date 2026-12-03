/**
 * MACROFASE 05 (F) — Informes financieros (API). Funcionan sin IA. Solo del usuario autenticado; sin URLs públicas,
 * sin compartir y sin correo: el informe se ve en la app y se exporta en el propio dispositivo.
 *
 *   POST   /api/ai/reports/preview   informe dinámico (se calcula ahora; no guarda nada; no invalida cachés);
 *                                     con enrich:true, además un resumen redactado con IA (validado) o el motivo
 *   GET    /api/ai/reports           informes conservados
 *   POST   /api/ai/reports           conservar uno (o regenerarlo: nuevo documento que apunta al anterior)
 *   GET    /api/ai/reports/:id       un informe conservado, tal como se guardó
 *   DELETE /api/ai/reports/:id       borrar uno conservado (solo esa copia; ningún dato financiero)
 */
import { Router } from 'express';
import mongoose from 'mongoose';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, concurrencyLimit, HttpError, rateLimit } from '../http.js';
import { ReportSnapshot } from '../models/AiAuto.js';
import { PeriodError, REPORT_KINDS, type PeriodParams, type ReportKind } from '../ai/reports/period.js';
import { generateReport, listReports, storeReport } from '../ai/reports/runtime.js';
import { gatewaySummaryRunner } from '../ai/reports/scheduled.js';
import { enrichSummary } from '../ai/reports/summary.js';
import { owner } from './ai.js';
import { requireFeature } from '../services/commerce.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);
const perUser = (req: unknown) => (req as AuthRequest).userId || 'x';
// MACROFASE 06 (E/G): generar un informe recorre mucho historial; dos a la vez por persona y pocas en total.
const generating = concurrencyLimit(2, 6, (req) => `report:${perUser(req)}`);
const oid = (id: string) => new mongoose.Types.ObjectId(id);

function paramsOf(body: unknown): { kind: ReportKind; params: PeriodParams } {
  const raw = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const kind = raw.kind as ReportKind;
  if (!REPORT_KINDS.includes(kind)) throw new HttpError(400, 'Tipo de informe no válido.');
  const str = (value: unknown) => (typeof value === 'string' && value.length <= 10 ? value : undefined);
  return {
    kind,
    params: {
      week: str(raw.week),
      month: str(raw.month),
      year: typeof raw.year === 'number' || typeof raw.year === 'string' ? String(raw.year).slice(0, 4) : undefined,
      days: typeof raw.days === 'number' ? raw.days : undefined,
      from: str(raw.from),
      to: str(raw.to),
    },
  };
}

async function build(userId: string, body: unknown) {
  const { kind, params } = paramsOf(body);
  try {
    return await generateReport(userId, kind, params);
  } catch (error) {
    if (error instanceof PeriodError) throw new HttpError(400, error.message);
    throw error;
  }
}

function validId(id: string) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Ese informe no existe.');
  return oid(id);
}

// MACROFASE 08: el informe del mes es gratuito; los demás tipos son Plus (solo si el cumplimiento está activo).
const advancedReport = requireFeature((req) => (req.body?.kind && req.body.kind !== 'monthly' ? 'reports.advanced' : null));

router.post('/preview', rateLimit(30, 10 * 60_000, perUser), advancedReport, generating, asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const report = await build(userId, req.body);
  // Redacción con IA solo si se pide expresamente; si no cuadra o falla, se queda el resumen determinista.
  const summary = req.body?.enrich === true ? await enrichSummary(userId, report, gatewaySummaryRunner) : null;
  res.json({ report, summary });
}));

router.get('/', asyncRoute(async (req, res) => {
  res.json({ reports: await listReports(owner(req as AuthRequest)) });
}));

router.post('/', rateLimit(20, 60 * 60_000, perUser), advancedReport, generating, asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const report = await build(userId, req.body);
  const supersedes = typeof req.body?.supersedes === 'string' ? req.body.supersedes : null;
  try {
    const stored = await storeReport(userId, report, 'manual', supersedes);
    res.status(201).json({ id: stored.id, report });
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(409, error.message);
    throw error;
  }
}));

router.get('/:id', asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const doc = await ReportSnapshot.findOne({ _id: validId(String(req.params.id)), userId: oid(userId) }).select('content summary origin supersedes generatedAt version').lean();
  if (!doc) throw new HttpError(404, 'Ese informe no existe.');
  const replacedBy = await ReportSnapshot.findOne({ userId: oid(userId), supersedes: doc._id }).select('_id').lean();
  res.json({ id: String(doc._id), origin: doc.origin, supersedes: doc.supersedes ? String(doc.supersedes) : null, replacedBy: replacedBy ? String(replacedBy._id) : null, report: doc.content, summary: doc.summary ?? null });
}));

router.delete('/:id', rateLimit(60, 60 * 60_000, perUser), asyncRoute(async (req, res) => {
  const userId = owner(req as AuthRequest);
  const result = await ReportSnapshot.deleteOne({ _id: validId(String(req.params.id)), userId: oid(userId) });
  if (!result.deletedCount) throw new HttpError(404, 'Ese informe no existe.');
  res.json({ deleted: true });
}));

export default router;
