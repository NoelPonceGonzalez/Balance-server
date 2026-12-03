/**
 * MACROFASE 05 (A) — Automatización con MongoDB: preferencias, bloqueo, huella, carga de datos, sugerencias y
 * bucle propio. Lee con los servicios de siempre; no escribe nada financiero. AUTOMATION_DISABLED=true lo apaga.
 */
import mongoose from 'mongoose';
import { AiSettings } from '../../models/AiAccess.js';
import { AiSuggestion, AutomationState } from '../../models/AiAuto.js';
import { InsightRecord } from '../../models/AiInvest.js';
import { Movement } from '../../models/Movement.js';
import { Snapshot } from '../../models/Snapshot.js';
import { budgetsFor, categoriesOf, fixedOverview, loadPfMoves } from '../../services/personal-finance.js';
import { planningOverview } from '../../services/planning.js';
import { featureRuns } from '../../services/commerce.js';
import { userToday } from '../../services/wealth.js';
import { requireIndexes } from '../../services/required-indexes.js';
import { shiftMonth, monthBounds } from '../../domain/personal-finance.js';
import { AUTO_RULES_VERSION, AUTOMATION_KINDS, runAutomation, runBatch, type AutoData, type AutomationPrefs, type AutomationStore } from './engine.js';
import { runJob } from '../../ops/jobs.js';

const oid = (userId: string) => new mongoose.Types.ObjectId(userId);
const SUGGESTION_TTL_DAYS = 120;

export async function automationPrefs(userId: string): Promise<AutomationPrefs> {
  const doc = await AiSettings.findOne({ userId: oid(userId) }).select('automation').lean();
  const auto = (doc as { automation?: Partial<AutomationPrefs> } | null)?.automation;
  return {
    enabled: auto?.enabled === true,
    kinds: auto?.kinds ?? [...AUTOMATION_KINDS],
    frequency: auto?.frequency === 'daily' ? 'daily' : 'weekly',
    excludeCategories: auto?.excludeCategories ?? [],
    excludeMerchants: auto?.excludeMerchants ?? [],
  };
}

/** Datos de una pasada, acotados: 24 meses de movimientos, fijos, presupuestos del mes y 400 días de fotos. */
export async function loadAutoData(userId: string): Promise<AutoData> {
  const today = await userToday(userId);
  const from = monthBounds(shiftMonth(today.slice(0, 7), -24)).from;
  const since = new Date(Date.now() - 90 * 86_400_000);
  const [moves, categories, fixed, budgets, snapshots, planning, insights, decided] = await Promise.all([
    loadPfMoves(userId, from, today),
    categoriesOf(userId),
    fixedOverview(userId),
    budgetsFor(userId, null),
    Snapshot.find({ userId, day: { $gte: new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10) } }).sort({ day: 1 }).select('day availableEur netWorthEur').lean(),
    planningOverview(userId),
    InsightRecord.find({ userId: oid(userId), kind: 'concentration', day: { $gte: since.toISOString().slice(0, 10) } }).sort({ day: 1 }).select('day metrics').lean(),
    AiSuggestion.find({ userId: oid(userId), kind: 'recurring', stage: { $in: ['confirmed', 'dismissed'] } }).select('payload stage decision').lean(),
  ]);
  const monthFrom = monthBounds(today.slice(0, 7)).from;
  const thisMonth = moves.filter((move) => move.date.slice(0, 10) >= monthFrom);
  const decisions: Record<string, 'confirmed' | 'dismissed'> = {};
  for (const row of decided) {
    const key = (row.payload as { seriesKey?: string } | null)?.seriesKey;
    if (key) decisions[key] = row.stage === 'dismissed' ? 'dismissed' : 'confirmed';
  }
  const first = insights[0] as { day: string; metrics?: { top1Share?: number | null } } | undefined;
  const last = insights[insights.length - 1] as { day: string; metrics?: { top1Share?: number | null } } | undefined;
  return {
    today,
    moves,
    categories,
    fixed: fixed.fixed.map((row) => ({ id: row.id, planId: row.planId, name: row.name, amount: row.amount, direction: row.direction, kind: row.kind, dayOfMonth: row.kind === 'recurring' ? Number(/día (\d+)/.exec(row.rhythm)?.[1] ?? NaN) || null : null, subscription: row.subscription, status: row.status as 'active' | 'cancelled' })),
    fixedSubscriptions: fixed.subscriptions.items.filter((row) => row.status === 'active').map((row) => ({ name: row.name, monthly: row.monthlyEstimate, annual: row.annualEstimate })),
    budgets: budgets.budgets.map((row) => ({ id: row.id, category: row.category, amount: row.amount, spent: row.spent, used: row.used, over: row.over })),
    snapshots: snapshots.map((row) => ({ day: row.day, availableEur: row.availableEur ?? null, netEur: row.netWorthEur ?? null })),
    planning: { capacity: { historicAverage: planning.capacity.historicAverage, committedMonthly: planning.capacity.committedMonthly }, goals: planning.goals.map((goal) => ({ name: goal.name, status: goal.status, monthlySavings: goal.monthlySavings, contributedConfirmed: goal.contributedConfirmed, shared: goal.shared })) },
    concentration: first && last && first.day !== last.day ? { now: last.metrics?.top1Share ?? null, before: first.metrics?.top1Share ?? null, beforeDay: first.day } : null,
    quality: {
      unknown: thisMonth.filter((move) => move.eur == null).length,
      uncategorized: thisMonth.filter((move) => move.cls === 'expense' && !move.category).length,
      review: thisMonth.filter((move) => move.review).length,
    },
    decisions,
  };
}

export const mongoAutomationStore: AutomationStore = {
  prefs: automationPrefs,
  async acquire(userId, now, leaseMs) {
    await requireIndexes(AutomationState, ['userId_1']);
    const filter = { userId: oid(userId), $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] };
    try {
      const doc = await AutomationState.findOneAndUpdate(filter, { $set: { leaseUntil: new Date(now.getTime() + leaseMs) } }, { upsert: true, new: false }).lean();
      return { lastRunAt: doc?.lastRunAt ?? null, nextRunAt: doc?.nextRunAt ?? null, fingerprint: doc?.fingerprint ?? '' };
    } catch (error) {
      // Otro proceso tiene el bloqueo vigente: el upsert choca con el índice único.
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }
  },
  async release(userId, update) {
    await AutomationState.updateOne({ userId: oid(userId) }, { $set: { leaseUntil: null, lastRunAt: update.lastRunAt, nextRunAt: update.nextRunAt, fingerprint: update.fingerprint, lastResult: update.result }, $inc: { runs: 1 } });
  },
  async fingerprint(userId) {
    const [count, latest] = await Promise.all([
      Movement.countDocuments({ userId }),
      Movement.findOne({ userId }).sort({ updatedAt: -1 }).select('updatedAt').lean(),
    ]);
    return `${count}:${latest?.updatedAt ? new Date(latest.updatedAt as unknown as string).toISOString() : '-'}`;
  },
  load: loadAutoData,
  async upsert(userId, drafts, now) {
    await requireIndexes(AiSuggestion, ['userId_1_key_1']);
    const expiresAt = new Date(now.getTime() + SUGGESTION_TTL_DAYS * 86_400_000);
    let created = 0;
    for (const draft of drafts) {
      const result = await AiSuggestion.updateOne(
        { userId: oid(userId), key: draft.key },
        {
          $setOnInsert: { kind: draft.kind, stage: 'suggested', detectedAt: now, origin: 'rules' },
          $set: { title: draft.title.slice(0, 200), body: draft.body.slice(0, 600), evidence: draft.evidence, payload: draft.payload, priority: draft.priority, rulesVersion: AUTO_RULES_VERSION, evaluatedAt: now, expiresAt },
        },
        { upsert: true },
      );
      if (result.upsertedCount) created += 1;
      // Una caducada que vuelve a darse se reabre; las descartadas y confirmadas no se tocan.
      else await AiSuggestion.updateOne({ userId: oid(userId), key: draft.key, stage: 'expired' }, { $set: { stage: 'suggested' } });
    }
    return created;
  },
  async expireMissing(userId, liveKeys, now) {
    const result = await AiSuggestion.updateMany({ userId: oid(userId), stage: { $in: ['suggested', 'simulated'] }, key: { $nin: liveKeys } }, { $set: { stage: 'expired', evaluatedAt: now } });
    return result.modifiedCount;
  },
};

let running = false;
export const AUTOMATION_INTERVAL_MS = 60 * 60_000;

/** Una pasada para los usuarios con automatización activada cuya siguiente evaluación ya toca (por lotes). */
export async function automationSweep(batch = 200, concurrency = 2) {
  if (running) return { users: 0, ok: 0, skipped: 0, errors: 0 };
  running = true;
  try {
    const enabled = await AiSettings.find({ 'automation.enabled': true }).select('userId').limit(5000).lean();
    const ids = enabled.map((row) => row.userId);
    const states = await AutomationState.find({ userId: { $in: ids } }).select('userId nextRunAt').lean();
    const next = new Map(states.map((row) => [String(row.userId), row.nextRunAt]));
    const now = new Date();
    const pending = ids.map(String).filter((id) => { const at = next.get(id); return !at || at <= now; }).slice(0, batch);
    const allowed = await Promise.all(pending.map((id) => featureRuns(id, 'automation')));
    const due = pending.filter((_, index) => allowed[index]);
    return await runBatch(due, (userId) => runAutomation(userId, mongoAutomationStore), concurrency);
  } finally {
    running = false;
  }
}

export function startAutomationLoop(): void {
  if (process.env.AUTOMATION_DISABLED === 'true') return;
  // MACROFASE 06 (G): prioridad baja (no retrasa los avisos tradicionales).
  const tick = () => void runJob('automatizacion', () => automationSweep()
    .then((out) => { if (out.users) console.log(`automatización: ${out.users} usuarios, ${out.ok} evaluados, ${out.skipped} sin cambios, ${out.errors} errores`); }), { priority: 'low', intervalMs: AUTOMATION_INTERVAL_MS });
  const timer = setInterval(tick, AUTOMATION_INTERVAL_MS);
  timer.unref?.();
  setTimeout(tick, 120_000).unref?.();
}
