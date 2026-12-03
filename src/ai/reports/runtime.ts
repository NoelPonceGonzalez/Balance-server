/**
 * MACROFASE 05 (F) — Carga de datos de un informe con los servicios de siempre (mismos contratos que las pantallas) y
 * conservación de informes. Nada aquí escribe datos financieros: un informe conservado es una copia de lectura.
 */
import mongoose from 'mongoose';
import { Budget } from '../../models/Budget.js';
import { ReportSnapshot } from '../../models/AiAuto.js';
import { User } from '../../models/User.js';
import { financialContext } from '../../services/financial-context.js';
import { investmentsAnalysis } from '../../services/investments.js';
import { categoriesOf, loadPfMoves } from '../../services/personal-finance.js';
import { userToday, wealthSeries } from '../../services/wealth.js';
import { cached } from '../cache.js';
import { analyze } from '../auto/engine.js';
import { automationPrefs, loadAutoData } from '../auto/runtime.js';
import { buildReport, type ReportInput } from './builder.js';
import { addDays, daysBetween, resolvePeriod, type PeriodParams, type ReportKind, type ReportPeriod } from './period.js';
import { statementsOf } from './statements.js';
import type { ReportContent } from './types.js';

const oid = (id: string) => new mongoose.Types.ObjectId(id);
const DATA_TTL = 5 * 60_000;
export const MAX_STORED_REPORTS = 200;

export async function loadReportInput(userId: string, period: ReportPeriod, now = new Date()): Promise<ReportInput> {
  const [today, user] = await Promise.all([userToday(userId), User.findById(userId).select('timezone').lean()]);
  const starts = [period.from, addDays(period.to, -365), period.previous?.from, period.lastYear?.from].filter((value): value is string => Boolean(value));
  const earliest = starts.sort()[0];
  const end = period.to < today ? period.to : today;
  const wealthDays = Math.min(730, Math.max(7, daysBetween(addDays(period.from, -7), today)));
  const [moves, categories, budgets, auto, prefs, series, context, performance] = await Promise.all([
    loadPfMoves(userId, earliest, end),
    categoriesOf(userId),
    period.kind === 'monthly' ? Budget.find({ userId, archived: { $ne: true } }).lean() : Promise.resolve([]),
    cached(userId, 'auto-data', DATA_TTL, () => loadAutoData(userId)),
    automationPrefs(userId),
    wealthSeries(userId, wealthDays),
    financialContext(userId, { horizonDays: 31 }),
    period.kind === 'investments' ? investmentsAnalysis(userId, period.days) : Promise.resolve(null),
  ]);
  const analysis = analyze(auto, prefs);
  const view = context.wealth.view;
  const inv = context.investments;
  return {
    today,
    timezone: (user as { timezone?: string } | null)?.timezone || 'Europe/Madrid',
    generatedAt: now.toISOString(),
    moves,
    categories,
    budgets: (budgets as { _id: unknown; category: string; amount: number; from: string; to?: string }[]).map((doc) => ({ id: String(doc._id), category: doc.category, amount: doc.amount, from: doc.from, to: doc.to || null })),
    recurring: analysis.series,
    subscriptions: { monthly: analysis.savings.subscriptionsMonthly, annual: analysis.savings.subscriptionsAnnual },
    netWorth: series.points.map((point) => ({ day: point.day, netEur: point.netEur, complete: point.complete })),
    current: {
      asOf: today,
      netEur: view.net.eur,
      assetsEur: view.assets.eur,
      liabilitiesEur: view.liabilities.eur,
      availableEur: view.liquidity.available?.eur ?? null,
      missing: view.coverage.missing,
      goals: context.planning.goals.filter((goal) => goal.status !== 'archived').map((goal) => ({ name: goal.name, targetAmount: goal.targetAmount, targetDate: goal.targetDate, accumulated: goal.progress.accumulated, pct: goal.progress.pct, state: goal.status === 'paused' ? 'paused' : goal.progress.state })),
      shared: context.shared,
      upcoming: context.commitments.events.map((row) => ({ date: row.date, name: row.name, amount: row.amount, direction: row.direction, status: row.status, source: row.source })),
      tax: context.tax,
    },
    investments: period.kind === 'investments'
      ? {
          totals: inv.totals,
          basis: { cost: inv.basis.cost, result: inv.basis.result },
          byClass: inv.exposure.byClass.rows.map((row) => ({ label: row.label, eur: row.eur, share: row.share })),
          byCurrency: inv.exposure.byCurrency.rows.map((row) => ({ label: row.label, eur: row.eur, share: row.share })),
          concentration: inv.exposure.concentration,
          positions: inv.positions.map((row) => ({ name: row.name, assetClass: row.assetClass, valueEur: row.valueEur, unrealizedEur: row.unrealizedEur, unrealizedPct: row.unrealizedPct, totalEur: row.totalEur, quantity: row.quantity })),
          missing: [...(inv.totals.valueComplete ? [] : ['Alguna posición sin valor actual']), ...(inv.totals.unrealizedEur == null ? ['Alguna posición sin coste conocido'] : [])],
        }
      : null,
    performance: performance
      ? { twr: { status: performance.twr.status, cumulative: performance.twr.cumulative, annual: performance.twr.annual, from: performance.twr.from, to: performance.twr.to }, volatility: performance.volatility, maxDrawdown: performance.maxDrawdown, counts: performance.counts }
      : null,
  };
}

/** Informe dinámico: se calcula ahora con los datos de ahora. */
export async function generateReport(userId: string, kind: ReportKind, params: PeriodParams, now = new Date()): Promise<ReportContent> {
  const today = await userToday(userId);
  const period = resolvePeriod(kind, params, today);
  const input = await loadReportInput(userId, period, now);
  const content = buildReport(period, input);
  return { ...content, statements: statementsOf(content) };
}

export interface StoredReportRow {
  id: string;
  kind: string;
  from: string;
  to: string;
  label: string;
  generatedAt: string;
  version: string;
  origin: string;
  supersedes: string | null;
  superseded: boolean;
}

export async function listReports(userId: string): Promise<StoredReportRow[]> {
  const docs = await ReportSnapshot.find({ userId: oid(userId) }).sort({ generatedAt: -1 }).limit(MAX_STORED_REPORTS).select('kind from to generatedAt version origin supersedes content.period.label').lean();
  const replaced = new Set(docs.map((doc) => (doc.supersedes ? String(doc.supersedes) : '')).filter(Boolean));
  return docs.map((doc) => ({
    id: String(doc._id),
    kind: doc.kind,
    from: doc.from,
    to: doc.to,
    label: String((doc.content as { period?: { label?: string } } | null)?.period?.label || `${doc.from} – ${doc.to}`),
    generatedAt: new Date(doc.generatedAt as unknown as string).toISOString(),
    version: doc.version,
    origin: doc.origin,
    supersedes: doc.supersedes ? String(doc.supersedes) : null,
    superseded: replaced.has(String(doc._id)),
  }));
}

/**
 * Conserva un informe. Regenerar crea otro documento que apunta al anterior (`supersedes`): el antiguo no se toca.
 * Los programados son uno por periodo (índice único parcial); si ya existe, se devuelve el que hay.
 */
export async function storeReport(userId: string, content: ReportContent, origin: 'manual' | 'scheduled', supersedes: string | null = null): Promise<{ id: string; created: boolean }> {
  if (supersedes) {
    if (!mongoose.isValidObjectId(supersedes)) throw new RangeError('Ese informe no existe.');
    const previous = await ReportSnapshot.findOne({ _id: oid(supersedes), userId: oid(userId) }).select('kind from').lean();
    if (!previous) throw new RangeError('Ese informe no existe.');
    if (previous.kind !== content.kind || previous.from !== content.period.from) throw new RangeError('Solo se puede regenerar el mismo informe (mismo tipo y periodo).');
  }
  const count = await ReportSnapshot.countDocuments({ userId: oid(userId) });
  if (count >= MAX_STORED_REPORTS) throw new RangeError(`Tienes ${MAX_STORED_REPORTS} informes guardados: borra alguno antes de guardar otro.`);
  try {
    const doc = await ReportSnapshot.create({
      userId: oid(userId), kind: content.kind, from: content.period.from, to: content.period.to, generatedAt: new Date(content.generatedAt), version: content.version,
      origin, supersedes: supersedes ? oid(supersedes) : null, content, summary: null,
    });
    return { id: String(doc._id), created: true };
  } catch (error) {
    if ((error as { code?: number }).code === 11000 && origin === 'scheduled') {
      const existing = await ReportSnapshot.findOne({ userId: oid(userId), kind: content.kind, from: content.period.from, origin: 'scheduled' }).select('_id').lean();
      if (existing) return { id: String(existing._id), created: false };
    }
    throw error;
  }
}
