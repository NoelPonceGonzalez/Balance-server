/**
 * MACROFASE 05 (E.5) — Anomalías y cambios de recurrencias como avisos inteligentes. Reutiliza el sistema de M04
 * (consentimiento de activarlos, categorías, deduplicación, espera, silencio, límites y caducidad). Un hecho, un
 * aviso: la subida de un recurrente sale como «recurrencia», no también como anomalía.
 */
import type { SmartCandidate } from '../smart/detectors.js';
import type { SmartPrefs } from '../smart/policy.js';
import { analyze, type AutoData, type AutomationPrefs } from './engine.js';

export function smartCandidatesOf(data: AutoData, prefs: Pick<AutomationPrefs, 'excludeCategories' | 'excludeMerchants'>, categories: string[]): SmartCandidate[] {
  const wantsAnomalies = categories.includes('anomalies');
  const wantsRecurring = categories.includes('recurring');
  if (!wantsAnomalies && !wantsRecurring) return [];
  const analysis = analyze(data, prefs);
  const out: SmartCandidate[] = [];
  if (wantsAnomalies) {
    for (const row of analysis.anomalies) {
      if (row.kind === 'recurring-increase') continue;
      out.push({ category: 'anomalies', dedupeKey: `anomaly:${row.key}`, priority: row.priority, title: row.title, body: row.what.slice(0, 240), facts: { impact: row.impact }, url: '/' });
    }
  }
  if (wantsRecurring) {
    for (const change of analysis.changes) {
      if (change.kind !== 'price-increase' && change.kind !== 'duplicate-charge' && change.kind !== 'new') continue;
      out.push({ category: 'recurring', dedupeKey: `recurring:${change.key}`, priority: change.kind === 'duplicate-charge' ? 2 : 3, title: change.title, body: change.detail.slice(0, 240), facts: { impact: change.impactMonthly }, url: '/' });
    }
  }
  return out;
}

/** Proveedor de candidatos para `runSmart` (carga los datos solo si el usuario activó esas categorías). */
export function smartExtra(load: (userId: string) => Promise<AutoData>, prefsOf: (userId: string) => Promise<AutomationPrefs>) {
  return async (userId: string, prefs: SmartPrefs): Promise<SmartCandidate[]> => {
    if (!prefs.categories.includes('anomalies') && !prefs.categories.includes('recurring')) return [];
    const [data, auto] = await Promise.all([load(userId), prefsOf(userId)]);
    return smartCandidatesOf(data, auto, prefs.categories);
  };
}
