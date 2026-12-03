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

export interface ReadyReport {
  id: string;
  kind: string;
  label: string;
}

const KIND_TEXT: Record<string, string> = { weekly: 'semanal', monthly: 'mensual', annual: 'anual', investments: 'de cartera', custom: 'personalizado' };

/**
 * MACROFASE 05 (H) — Aviso breve de que hay un resumen periódico listo. Sin cifras ni datos sensibles: el detalle se ve
 * al abrir Balance. Uno por informe (deduplicado por su id).
 */
export function summaryCandidates(ready: ReadyReport[]): SmartCandidate[] {
  return ready.map((row) => ({
    category: 'summaries',
    dedupeKey: `summary:${row.id}`,
    priority: 3,
    title: `Tu resumen ${KIND_TEXT[row.kind] || ''} está listo`.replace(/\s+/g, ' '),
    body: 'Ábrelo en Finanzas › Informes.',
    facts: {},
    url: '/',
  }));
}

/** Proveedor de candidatos para `runSmart` (carga los datos solo si el usuario activó esas categorías). */
export function smartExtra(
  load: (userId: string) => Promise<AutoData>,
  prefsOf: (userId: string) => Promise<AutomationPrefs>,
  readyOf?: (userId: string) => Promise<ReadyReport[]>,
) {
  return async (userId: string, prefs: SmartPrefs): Promise<SmartCandidate[]> => {
    const out: SmartCandidate[] = [];
    if (readyOf && prefs.categories.includes('summaries')) out.push(...summaryCandidates(await readyOf(userId)));
    if (!prefs.categories.includes('anomalies') && !prefs.categories.includes('recurring')) return out;
    const [data, auto] = await Promise.all([load(userId), prefsOf(userId)]);
    return [...out, ...smartCandidatesOf(data, auto, prefs.categories)];
  };
}
