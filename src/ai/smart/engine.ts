/**
 * MACROFASE 04 (D) — Una pasada de avisos inteligentes para un usuario. Apagados por defecto (opt-in).
 *
 *  · Detección y decisión deterministas (detectors + policy). La IA solo puede reescribir el texto, con un tiempo
 *    máximo corto; si falla, tarda, no está o mete cifras que no están en los datos, se usa el texto determinista.
 *  · Se registra antes de avisar (índice único por usuario y clave): dos pasadas a la vez no duplican.
 *  · Primera pasada: lo meramente informativo que ya existía (prioridad 3) entra como línea base, sin avisar,
 *    para no inundar a quien acaba de activarlos.
 *  · Independiente de los avisos tradicionales: otro bucle, otra colección de control; nunca los retrasa.
 */
import { ungroundedAgainst } from '../context/grounding.js';
import type { FinanceSource } from '../context/types.js';
import { detect, SMART_CATEGORIES, type SmartCandidate } from './detectors.js';
import { localClock, planSmart, type SkipReason, type SmartPrefs, type SmartState } from './policy.js';

export interface SmartSettings {
  smart: SmartPrefs & { enrich: boolean };
  timeZone: string;
}

export interface SmartRecord {
  candidate: SmartCandidate;
  status: 'sent' | 'baseline';
  body: string;
  enriched: boolean;
}

export interface SmartStore {
  settings(userId: string): Promise<SmartSettings | null>;
  state(userId: string, day: string, timeZone: string): Promise<SmartState & { hasAny: boolean }>;
  /** Inserta si no existe. Devuelve true si lo ha insertado esta llamada. */
  record(userId: string, row: SmartRecord): Promise<boolean>;
  /** Aviso en el centro de notificaciones y push (si hay dispositivo). */
  notify(userId: string, notice: { key: string; title: string; body: string; url: string }): Promise<void>;
}

export interface SmartDeps {
  store: SmartStore;
  source: FinanceSource;
  now?: () => Date;
  /**
   * MACROFASE 05: candidatos de otros detectores deterministas (anomalías, recurrencias, resúmenes). Si fallan, los
   * avisos de siempre siguen saliendo.
   */
  extra?: (userId: string, prefs: SmartPrefs) => Promise<SmartCandidate[]>;
  /** Reescritura opcional con IA. Debe respetar su propio tiempo máximo; null = usar el texto determinista. */
  enrich?: (userId: string, candidate: SmartCandidate) => Promise<string | null>;
}

export interface SmartReport {
  status: 'disabled' | 'ok' | 'error';
  candidates: number;
  sent: string[];
  baseline: string[];
  deferred: string[];
  skipped: { key: string; reason: SkipReason }[];
  enriched: number;
  enrichFailed: number;
  ms: number;
}

/** Texto final: el enriquecido solo si existe, es corto y no trae cifras que no estén en los datos del aviso. */
async function textOf(userId: string, candidate: SmartCandidate, deps: SmartDeps, enrich: boolean): Promise<{ body: string; enriched: boolean; failed: boolean }> {
  // MACROFASE 05 (H): el aviso de resumen listo no lleva cifras ni se redacta con IA.
  if (!enrich || !deps.enrich || candidate.category === 'summaries') return { body: candidate.body, enriched: false, failed: false };
  try {
    const text = await deps.enrich(userId, candidate);
    if (!text || text.length > 240 || ungroundedAgainst(text, { facts: candidate.facts, body: candidate.body, title: candidate.title }).length) return { body: candidate.body, enriched: false, failed: Boolean(text) };
    return { body: text, enriched: true, failed: false };
  } catch {
    return { body: candidate.body, enriched: false, failed: true };
  }
}

/**
 * Junta los candidatos de siempre con los adicionales sin repetir un mismo hecho: misma clave, o una anomalía de
 * concentración cuando ya hay aviso de concentración.
 */
export async function withExtra(userId: string, base: SmartCandidate[], deps: Pick<SmartDeps, 'extra'>, prefs: SmartPrefs): Promise<SmartCandidate[]> {
  if (!deps.extra) return base;
  let extra: SmartCandidate[] = [];
  try {
    extra = await deps.extra(userId, prefs);
  } catch {
    extra = [];
  }
  const keys = new Set(base.map((row) => row.dedupeKey));
  const hasConcentration = base.some((row) => row.category === 'concentration');
  const out = [...base];
  for (const row of extra) {
    if (keys.has(row.dedupeKey)) continue;
    if (hasConcentration && row.dedupeKey.startsWith('anomaly:concentration:')) continue;
    keys.add(row.dedupeKey);
    out.push(row);
  }
  return out;
}

export async function runSmart(userId: string, deps: SmartDeps): Promise<SmartReport> {
  const started = Date.now();
  const report: SmartReport = { status: 'ok', candidates: 0, sent: [], baseline: [], deferred: [], skipped: [], enriched: 0, enrichFailed: 0, ms: 0 };
  const settings = await deps.store.settings(userId);
  if (!settings?.smart.enabled) return { ...report, status: 'disabled', ms: Date.now() - started };
  const now = (deps.now ?? (() => new Date()))();
  const snap = await deps.source.load(userId);
  const candidates = await withExtra(userId, detect(snap), deps, settings.smart);
  report.candidates = candidates.length;
  const { day } = localClock(now, settings.timeZone);
  const state = await deps.store.state(userId, day, settings.timeZone);
  let pending = candidates;
  if (!state.hasAny) {
    for (const candidate of candidates.filter((row) => row.priority === 3)) {
      if (await deps.store.record(userId, { candidate, status: 'baseline', body: candidate.body, enriched: false })) report.baseline.push(candidate.dedupeKey);
      state.known.add(candidate.dedupeKey);
    }
    pending = candidates.filter((row) => row.priority !== 3);
  }
  const plan = planSmart(pending, settings.smart, state, now, settings.timeZone);
  report.deferred = plan.deferred.map((row) => row.dedupeKey);
  report.skipped = plan.skipped.map((row) => ({ key: row.candidate.dedupeKey, reason: row.reason }));
  if (plan.digest) {
    const inserted: SmartCandidate[] = [];
    for (const candidate of plan.send) {
      if (await deps.store.record(userId, { candidate, status: 'sent', body: candidate.body, enriched: false })) inserted.push(candidate);
    }
    if (inserted.length) {
      await deps.store.notify(userId, { key: `smart:digest:${day}:${inserted.map((row) => row.dedupeKey).join('|').slice(0, 300)}`, title: inserted.length > 1 ? `Balance: ${inserted.length} novedades` : inserted[0].title, body: inserted.length > 1 ? inserted.map((row) => row.title).join(' · ').slice(0, 240) : inserted[0].body, url: '/' });
      report.sent.push(...inserted.map((row) => row.dedupeKey));
    }
  } else {
    for (const candidate of plan.send) {
      const text = await textOf(userId, candidate, deps, settings.smart.enrich);
      if (text.enriched) report.enriched += 1;
      if (text.failed) report.enrichFailed += 1;
      // Registrar primero: si otra pasada ya lo registró, no se avisa dos veces.
      if (!(await deps.store.record(userId, { candidate, status: 'sent', body: text.body, enriched: text.enriched }))) continue;
      await deps.store.notify(userId, { key: `smart:${candidate.dedupeKey}`, title: candidate.title, body: text.body, url: candidate.url });
      report.sent.push(candidate.dedupeKey);
    }
  }
  report.ms = Date.now() - started;
  return report;
}

/** Vista previa sin efectos: qué saldría ahora y por qué no sale lo demás. */
export async function previewSmart(userId: string, deps: Pick<SmartDeps, 'store' | 'source' | 'now' | 'extra'>, prefsOverride?: Partial<SmartPrefs>) {
  const settings = await deps.store.settings(userId);
  const now = (deps.now ?? (() => new Date()))();
  const timeZone = settings?.timeZone || 'Europe/Madrid';
  const prefs: SmartPrefs = { enabled: true, categories: [...SMART_CATEGORIES], maxPerDay: 2, quietFrom: '22:00', quietTo: '08:00', digest: false, cooldownHours: 72, ...(settings?.smart || {}), ...prefsOverride };
  const snap = await deps.source.load(userId);
  const candidates = await withExtra(userId, detect(snap), deps as Pick<SmartDeps, 'extra'>, prefs);
  const { day } = localClock(now, timeZone);
  const state = await deps.store.state(userId, day, timeZone);
  const plan = planSmart(candidates, { ...prefs, enabled: true }, state, now, timeZone);
  return {
    enabled: Boolean(settings?.smart.enabled),
    candidates: candidates.map((row) => ({ category: row.category, priority: row.priority, title: row.title, body: row.body })),
    wouldSend: plan.send.map((row) => row.title),
    deferred: plan.deferred.map((row) => row.title),
    skipped: plan.skipped.map((row) => ({ title: row.candidate.title, reason: row.reason })),
  };
}
