/**
 * MACROFASE 04 (D) — Qué avisos salen y cuándo. Puro: deduplicación, categorías elegidas, espera entre avisos de la
 * misma categoría, máximo diario, horas de silencio (en la zona del usuario) y resumen opcional en un solo aviso.
 */
import type { SmartCandidate, SmartCategory } from './detectors.js';

export interface SmartPrefs {
  enabled: boolean;
  categories: string[];
  maxPerDay: number;
  quietFrom: string;
  quietTo: string;
  digest: boolean;
  cooldownHours: number;
}

export interface SmartState {
  /** Claves ya registradas (enviadas, de línea base o descartadas). */
  known: Set<string>;
  /** Avisos enviados hoy (día local del usuario). */
  sentToday: number;
  /** Último envío por categoría. */
  lastByCategory: Partial<Record<SmartCategory, Date>>;
}

export type SkipReason = 'disabled' | 'category_off' | 'duplicate' | 'cooldown' | 'daily_limit' | 'quiet_hours';

export interface SmartPlan {
  send: SmartCandidate[];
  /** Fuera por horas de silencio: se reintentan en la siguiente pasada (no se registran). */
  deferred: SmartCandidate[];
  skipped: { candidate: SmartCandidate; reason: SkipReason }[];
  /** Con `digest`, los avisos a enviar van juntos en uno. */
  digest: { title: string; body: string; keys: string[] } | null;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Hora local del usuario (HH:MM) y día local. */
export function localClock(now: Date, timeZone: string): { day: string; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  }
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '00';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

export function inQuietHours(now: Date, timeZone: string, from: string, to: string): boolean {
  const { minutes: at } = localClock(now, timeZone);
  const start = minutes(from);
  const end = minutes(to);
  if (start === end) return false;
  return start < end ? at >= start && at < end : at >= start || at < end;
}

export function planSmart(candidates: SmartCandidate[], prefs: SmartPrefs, state: SmartState, now: Date, timeZone: string): SmartPlan {
  const plan: SmartPlan = { send: [], deferred: [], skipped: [], digest: null };
  const ordered = [...candidates].sort((a, b) => a.priority - b.priority || a.dedupeKey.localeCompare(b.dedupeKey));
  const quiet = inQuietHours(now, timeZone, prefs.quietFrom, prefs.quietTo);
  const usedCategory = new Set<SmartCategory>();
  let budget = Math.max(0, prefs.maxPerDay - state.sentToday);
  for (const candidate of ordered) {
    const skip = (reason: SkipReason) => plan.skipped.push({ candidate, reason });
    if (!prefs.enabled) { skip('disabled'); continue; }
    if (!prefs.categories.includes(candidate.category)) { skip('category_off'); continue; }
    if (state.known.has(candidate.dedupeKey)) { skip('duplicate'); continue; }
    const last = state.lastByCategory[candidate.category];
    if ((last && now.getTime() - last.getTime() < prefs.cooldownHours * 3_600_000) || usedCategory.has(candidate.category)) { skip('cooldown'); continue; }
    if (quiet) { plan.deferred.push(candidate); continue; }
    if (budget <= 0) { skip('daily_limit'); continue; }
    plan.send.push(candidate);
    usedCategory.add(candidate.category);
    budget -= prefs.digest ? 0 : 1;
  }
  if (prefs.digest && plan.send.length > 1) {
    if (Math.max(0, prefs.maxPerDay - state.sentToday) <= 0) {
      for (const candidate of plan.send) plan.skipped.push({ candidate, reason: 'daily_limit' });
      plan.send = [];
    } else {
      plan.digest = {
        title: `Balance: ${plan.send.length} novedades`,
        body: plan.send.map((row) => row.title).join(' · ').slice(0, 240),
        keys: plan.send.map((row) => row.dedupeKey),
      };
    }
  }
  return plan;
}
