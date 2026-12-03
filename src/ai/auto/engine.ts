/**
 * MACROFASE 05 (A) — Motor de automatización financiera. Detecta, sugiere y prepara; nunca escribe dinero.
 *
 *  · Datos: una ventana acotada (24 meses de movimientos, fijos, presupuestos del mes, fotos diarias) cargada una
 *    vez por pasada; nunca un recorrido de todos los movimientos de todos los usuarios.
 *  · Incremental: si la huella de movimientos (número y última modificación) no cambió y no toca la pasada
 *    periódica, no se recalcula.
 *  · Idempotente y recuperable: bloqueo con caducidad por usuario; las sugerencias se guardan por clave única;
 *    una pasada repetida no duplica nada; si se corta, la siguiente la retoma al caducar el bloqueo.
 *  · Lo descartado no vuelve con la misma clave; un rechazo no autoriza nada sobre otras operaciones.
 *  · Sin IA obligatoria: todo lo de aquí es determinista.
 */
import { eurText } from './text.js';
import type { CategoryNode, PfMove } from '../../domain/personal-finance.js';
import { detectAnomalies, type Anomaly } from './anomalies.js';
import { merchantKey } from './merchant.js';
import { incomePatterns, savingsPatterns, spendingPatterns, type PlanningLike } from './patterns.js';
import { isSubscriptionLike, detectRecurring, recurringChanges, savingsView, type FixedRef, type RecurringChange, type RecurringSeries, type SavingsView } from './recurring.js';

export const AUTO_RULES_VERSION = 'auto-2026-12-03';
export const AUTOMATION_KINDS = ['recurring', 'anomalies', 'savings'] as const;
export type AutomationKind = (typeof AUTOMATION_KINDS)[number];

export interface AutomationPrefs {
  enabled: boolean;
  kinds: string[];
  frequency: 'daily' | 'weekly';
  excludeCategories: string[];
  excludeMerchants: string[];
}

export interface AutoData {
  today: string;
  moves: PfMove[];
  categories: CategoryNode[];
  fixed: FixedRef[];
  fixedSubscriptions: { name: string; monthly: number; annual: number }[];
  budgets: { id: string; category: string; amount: number; spent: number; used: number | null; over: boolean }[];
  snapshots: { day: string; availableEur: number | null; netEur: number | null }[];
  planning: PlanningLike | null;
  concentration: { now: number | null; before: number | null; beforeDay: string | null } | null;
  quality: { unknown: number; uncategorized: number; review: number };
  /** Decisiones previas del usuario sobre series recurrentes (clave de serie → decisión). */
  decisions: Record<string, 'confirmed' | 'dismissed'>;
}

export interface Analysis {
  series: RecurringSeries[];
  changes: RecurringChange[];
  savings: SavingsView;
  anomalies: Anomaly[];
}

/** Quita lo que el usuario excluyó (categorías o comercios) antes de analizar. */
export function applyExclusions(moves: PfMove[], prefs: Pick<AutomationPrefs, 'excludeCategories' | 'excludeMerchants'>): PfMove[] {
  const cats = new Set(prefs.excludeCategories.map((item) => item.trim().toLowerCase()).filter(Boolean));
  const shops = new Set(prefs.excludeMerchants.map((item) => merchantKey(item)).filter(Boolean));
  if (!cats.size && !shops.size) return moves;
  return moves.filter((move) => !cats.has((move.category || '').trim().toLowerCase()) && !shops.has(merchantKey(move.description || '')));
}

export function analyze(data: AutoData, prefs: Pick<AutomationPrefs, 'excludeCategories' | 'excludeMerchants'>): Analysis {
  const moves = applyExclusions(data.moves, prefs);
  const series = detectRecurring(moves, { today: data.today, fixed: data.fixed, decisions: data.decisions });
  const changes = recurringChanges(series, moves, data.today, data.budgets.map((row) => ({ category: row.category, amount: row.amount })));
  const savings = savingsView(series, changes, data.fixedSubscriptions);
  const anomalies = detectAnomalies({
    moves, today: data.today, categories: data.categories, budgets: data.budgets, recurringChanges: changes,
    recurringKeys: series.map((row) => row.key),
    periodicKeys: series.filter((row) => ['quarterly', 'semiannual', 'annual'].includes(row.cadence)).map((row) => row.key.slice(row.key.indexOf(':') + 1)),
    snapshots: data.snapshots, concentration: data.concentration, quality: data.quality,
  });
  return { series, changes, savings, anomalies };
}

export function patternsOf(data: AutoData, prefs: Pick<AutomationPrefs, 'excludeCategories' | 'excludeMerchants'>, includeShared = true) {
  const moves = applyExclusions(data.moves, prefs);
  const recurring = detectRecurring(moves, { today: data.today, fixed: data.fixed, decisions: data.decisions });
  const input = { moves, today: data.today, categories: data.categories, recurring, months: 12 };
  return { spending: spendingPatterns(input), income: incomePatterns(input), savings: savingsPatterns({ ...input, planning: data.planning, includeShared }) };
}

export interface SuggestionDraft {
  key: string;
  kind: 'recurring' | 'recurring-change' | 'anomaly' | 'saving';
  priority: number;
  title: string;
  body: string;
  evidence: Record<string, unknown>;
  payload: Record<string, unknown>;
}

/** Qué se le propone al usuario a partir del análisis (solo lo de las categorías que tiene activadas). */
export function draftsOf(analysis: Analysis, kinds: string[]): SuggestionDraft[] {
  const out: SuggestionDraft[] = [];
  if (kinds.includes('recurring')) {
    for (const row of analysis.series.filter((item) => item.status === 'possible' && item.direction === 'out')) {
      out.push({
        key: `recurring:${row.key}`, kind: 'recurring', priority: 3,
        title: `¿${row.name} es un gasto fijo?`,
        body: `${row.count} cargos ${row.cadence === 'monthly' ? 'mensuales' : 'periódicos'} de unos ${eurText(row.amount)} (≈ ${eurText(row.monthly)} al mes). Puedes convertirlo en un fijo${isSubscriptionLike(row) ? ' o marcarlo como suscripción' : ''}.`,
        evidence: { ...row.evidence, cadence: row.cadence },
        payload: { seriesKey: row.key, subscriptionLike: isSubscriptionLike(row), name: row.name, amount: row.amount, cadence: row.cadence, intervalDays: row.intervalDays, dayOfMonth: Number(row.lastDate.slice(8, 10)), lastDate: row.lastDate, nextEstimated: row.nextEstimated, category: row.category, monthly: row.monthly, annual: row.annual, direction: row.direction },
      });
    }
    for (const change of analysis.changes) {
      out.push({ key: `change:${change.key}`, kind: 'recurring-change', priority: change.kind === 'duplicate-charge' ? 2 : 3, title: change.title, body: change.detail, evidence: { items: change.evidence }, payload: { change: change.kind, seriesKey: change.seriesKey, impactMonthly: change.impactMonthly } });
    }
  }
  if (kinds.includes('anomalies')) {
    for (const row of analysis.anomalies) {
      out.push({ key: `anomaly:${row.key}`, kind: 'anomaly', priority: row.priority, title: row.title, body: row.what, evidence: { comparedTo: row.comparedTo, items: row.evidence, limitations: row.limitations, level: row.level }, payload: { anomaly: row.kind, impact: row.impact } });
    }
  }
  if (kinds.includes('savings')) {
    for (const overlap of analysis.savings.overlaps) {
      out.push({ key: `saving:overlap:${overlap.group}:${overlap.services.sort().join('|')}`, kind: 'saving', priority: 3, title: `Varios servicios de ${overlap.group}`, body: `${overlap.services.join(', ')}: unos ${eurText(overlap.monthly)} al mes en total. Solo tú sabes si los usas todos.`, evidence: { services: overlap.services }, payload: { monthly: overlap.monthly, annual: Math.round(overlap.monthly * 1200) / 100 } });
    }
  }
  return out;
}

export interface AutomationStore {
  prefs(userId: string): Promise<AutomationPrefs | null>;
  /** Intenta ocupar la pasada; null si otra la tiene. Devuelve el estado previo. */
  acquire(userId: string, now: Date, leaseMs: number): Promise<{ lastRunAt: Date | null; nextRunAt: Date | null; fingerprint: string } | null>;
  release(userId: string, update: { lastRunAt: Date; nextRunAt: Date; fingerprint: string; result: { suggested: number; expired: number; ms: number; error: string | null } }): Promise<void>;
  fingerprint(userId: string): Promise<string>;
  load(userId: string): Promise<AutoData>;
  /** Crea o refresca por clave; nunca reabre una descartada o confirmada. Devuelve cuántas son nuevas. */
  upsert(userId: string, drafts: SuggestionDraft[], now: Date): Promise<number>;
  /** Marca como caducadas las sugerencias vivas cuyo hecho ya no se da. */
  expireMissing(userId: string, liveKeys: string[], now: Date): Promise<number>;
}

export interface AutomationReport {
  status: 'disabled' | 'busy' | 'skipped' | 'ok' | 'error';
  suggested: number;
  expired: number;
  ms: number;
  error?: string;
}

const LEASE_MS = 5 * 60_000;

export function nextRun(now: Date, frequency: 'daily' | 'weekly'): Date {
  return new Date(now.getTime() + (frequency === 'daily' ? 1 : 7) * 86_400_000);
}

export async function runAutomation(userId: string, store: AutomationStore, options: { now?: Date; force?: boolean } = {}): Promise<AutomationReport> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const prefs = await store.prefs(userId);
  if (!prefs?.enabled) return { status: 'disabled', suggested: 0, expired: 0, ms: 0 };
  const previous = await store.acquire(userId, now, LEASE_MS);
  if (!previous) return { status: 'busy', suggested: 0, expired: 0, ms: 0 };
  let fingerprint = previous.fingerprint;
  try {
    fingerprint = await store.fingerprint(userId);
    const due = !previous.nextRunAt || previous.nextRunAt <= now;
    const changed = fingerprint !== previous.fingerprint;
    const recently = previous.lastRunAt && now.getTime() - previous.lastRunAt.getTime() < 6 * 3_600_000;
    if (!options.force && !due && (!changed || recently)) {
      await store.release(userId, { lastRunAt: previous.lastRunAt ?? now, nextRunAt: previous.nextRunAt ?? nextRun(now, prefs.frequency), fingerprint: previous.fingerprint, result: { suggested: 0, expired: 0, ms: Date.now() - started, error: null } });
      return { status: 'skipped', suggested: 0, expired: 0, ms: Date.now() - started };
    }
    const data = await store.load(userId);
    const drafts = draftsOf(analyze(data, prefs), prefs.kinds);
    const suggested = await store.upsert(userId, drafts, now);
    const expired = await store.expireMissing(userId, drafts.map((row) => row.key), now);
    const ms = Date.now() - started;
    await store.release(userId, { lastRunAt: now, nextRunAt: nextRun(now, prefs.frequency), fingerprint, result: { suggested, expired, ms, error: null } });
    return { status: 'ok', suggested, expired, ms };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : 'error';
    await store.release(userId, { lastRunAt: previous.lastRunAt ?? now, nextRunAt: new Date(now.getTime() + 3_600_000), fingerprint: previous.fingerprint, result: { suggested: 0, expired: 0, ms: Date.now() - started, error: message } }).catch(() => undefined);
    return { status: 'error', suggested: 0, expired: 0, ms: Date.now() - started, error: message };
  }
}

/** Ejecuta varias pasadas con concurrencia limitada (cada usuario aislado; un fallo no para a los demás). */
export async function runBatch(userIds: string[], run: (userId: string) => Promise<AutomationReport>, concurrency = 2): Promise<{ users: number; ok: number; skipped: number; errors: number }> {
  const out = { users: userIds.length, ok: 0, skipped: 0, errors: 0 };
  let index = 0;
  const worker = async () => {
    while (index < userIds.length) {
      const userId = userIds[index++];
      try {
        const report = await run(userId);
        if (report.status === 'ok') out.ok += 1;
        else if (report.status === 'error') out.errors += 1;
        else out.skipped += 1;
      } catch {
        out.errors += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, userIds.length)) }, worker));
  return out;
}
