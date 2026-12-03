/**
 * MACROFASE 05 (D) — Recurrencias y suscripciones detectadas en movimientos existentes. Determinista.
 *
 *  · Agrupa por comercio normalizado y sentido (cargo o cobro); mira intervalos, importes, cuentas y monedas.
 *  · Dos movimientos parecidos no bastan: semanal y mensual piden 3 o más; trimestral, semestral y anual se marcan
 *    como «posibles» con 2 y evidencia baja.
 *  · Si ya hay un fijo que lo cubre (nombre o importe y día), se marca como fijo existente: no se duplica (D112).
 *  · Cambios: subida de importe, nueva, no vista desde hace más de un ciclo y medio (nunca «cancelada»), cobro
 *    repetido sospechoso, cambio de frecuencia y peso en un presupuesto.
 */
import { dayText, eurText, plural } from './text.js';
import { equivalentCost, type PfMove } from '../../domain/personal-finance.js';
import { merchantKey, merchantLabel, normalizeText, sameMerchant } from './merchant.js';

export type Cadence = 'weekly' | 'monthly' | 'quarterly' | 'semiannual' | 'annual' | 'variable';
export type Evidence = 'alta' | 'media' | 'baja';
export type RecurringStatus = 'fixed' | 'confirmed' | 'possible' | 'dismissed' | 'unconfirmed';

export const CADENCE_LABEL: Record<Cadence, string> = {
  weekly: 'Semanal', monthly: 'Mensual', quarterly: 'Trimestral', semiannual: 'Semestral', annual: 'Anual', variable: 'Intervalo variable',
};

const BANDS: Record<Exclude<Cadence, 'variable'>, [number, number, number]> = {
  // [mínimo, máximo, días nominales]
  weekly: [6, 8, 7],
  monthly: [26, 35, 30.4375],
  quarterly: [84, 99, 91.3125],
  semiannual: [173, 193, 182.625],
  annual: [350, 380, 365.25],
};

export interface FixedRef {
  id: string;
  planId: string;
  name: string;
  amount: number;
  direction: 'in' | 'out';
  kind: 'recurring' | 'interval';
  dayOfMonth?: number | null;
  subscription: boolean;
  status: 'active' | 'cancelled';
}

export interface RecurringSeries {
  key: string;
  name: string;
  direction: 'out' | 'in';
  cadence: Cadence;
  /** Días entre cobros (mediana). */
  intervalDays: number;
  amount: number;
  amountMin: number;
  amountMax: number;
  /** El importe cambia (coeficiente de variación > 5 %). */
  variableAmount: boolean;
  count: number;
  firstDate: string;
  lastDate: string;
  nextEstimated: string | null;
  monthly: number;
  annual: number;
  accounts: string[];
  category: string;
  status: RecurringStatus;
  fixedId: string | null;
  evidence: { level: Evidence; occurrences: number; consistency: number; from: string; to: string; dates: string[]; amounts: number[]; limitations: string[] };
}

export type ChangeKind = 'price-increase' | 'new' | 'not-seen' | 'duplicate-charge' | 'frequency-change' | 'budget-weight';

export interface RecurringChange {
  key: string;
  kind: ChangeKind;
  seriesKey: string;
  title: string;
  detail: string;
  impactMonthly: number | null;
  evidence: string[];
}

const r2 = (value: number) => Math.round(value * 100) / 100;
const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + Math.round(n) * 86_400_000).toISOString().slice(0, 10);
const cv = (values: number[]) => {
  if (values.length < 2) return 0;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (!mean) return 0;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / Math.abs(mean);
};

function classifyCadence(intervals: number[]): { cadence: Cadence; consistency: number } | null {
  if (!intervals.length) return null;
  const m = median(intervals);
  for (const [cadence, [low, high]] of Object.entries(BANDS) as [Exclude<Cadence, 'variable'>, [number, number, number]][]) {
    if (m < low || m > high) continue;
    // Un ciclo saltado (p. ej. 60 días en una mensual) no rompe la serie, pero no cuenta como coherente.
    const fits = intervals.filter((gap) => gap >= low && gap <= high).length;
    const skipped = intervals.filter((gap) => gap >= low * 2 && gap <= high * 2).length;
    const consistency = fits / intervals.length;
    if (consistency + (skipped / intervals.length) * 0.5 >= 0.6) return { cadence, consistency: r2(consistency) };
  }
  if (intervals.length >= 3 && m >= 10 && cv(intervals) <= 0.35) return { cadence: 'variable', consistency: r2(1 - cv(intervals)) };
  return null;
}

function costOf(cadence: Cadence, amount: number, intervalDays: number): { monthly: number; annual: number } {
  if (cadence === 'monthly') return equivalentCost({ kind: 'recurring', amount, everyWeeks: undefined });
  if (cadence === 'weekly') return equivalentCost({ kind: 'interval', amount, everyWeeks: 1 });
  const perYear = cadence === 'quarterly' ? 4 : cadence === 'semiannual' ? 2 : cadence === 'annual' ? 1 : 365.25 / Math.max(1, intervalDays);
  return { monthly: r2((amount * perYear) / 12), annual: r2(amount * perYear) };
}

function nextOf(cadence: Cadence, last: string, intervalDays: number): string {
  if (cadence === 'monthly') {
    const [y, m, d] = last.split('-').map(Number);
    const target = new Date(Date.UTC(y, m, 1));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(d, lastDay));
    return target.toISOString().slice(0, 10);
  }
  return addDays(last, cadence === 'variable' ? intervalDays : BANDS[cadence][2]);
}

function matchFixed(key: string, direction: 'in' | 'out', amount: number, lastDate: string, cadence: Cadence, fixed: FixedRef[]): FixedRef | null {
  for (const item of fixed) {
    if (item.direction !== direction || item.status !== 'active') continue;
    const fixedKey = merchantKey(item.name);
    if (sameMerchant(fixedKey, key)) return item;
    const day = Number(lastDate.slice(8, 10));
    const closeAmount = Math.abs(item.amount - amount) <= Math.max(0.5, amount * 0.02);
    if (closeAmount && cadence === 'monthly' && item.kind === 'recurring' && item.dayOfMonth != null && Math.abs(item.dayOfMonth - day) <= 3) return item;
  }
  return null;
}

export interface DetectOptions {
  today: string;
  fixed: FixedRef[];
  /** Decisiones del usuario por clave de serie. */
  decisions?: Record<string, 'confirmed' | 'dismissed'>;
}

/** Movimientos útiles para recurrencias: gasto o ingreso ordinario con importe en euros y concepto reconocible. */
function usable(move: PfMove): move is PfMove & { eur: number } {
  return (move.cls === 'expense' || move.cls === 'income') && move.eur != null && move.eur > 0 && Boolean(merchantKey(move.description || ''));
}

export function detectRecurring(moves: PfMove[], options: DetectOptions): RecurringSeries[] {
  const groups = new Map<string, (PfMove & { eur: number })[]>();
  for (const move of moves) {
    if (!usable(move) || move.date > options.today) continue;
    const direction = move.cls === 'income' ? 'in' : 'out';
    const key = `${direction}:${merchantKey(move.description || '')}`;
    const list = groups.get(key) || [];
    list.push(move);
    groups.set(key, list);
  }
  const out: RecurringSeries[] = [];
  for (const [groupKey, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    // Cargos del mismo día cuentan como una ocurrencia (los duplicados se señalan aparte).
    const byDay: (PfMove & { eur: number })[] = [];
    for (const move of sorted) if (!byDay.length || byDay[byDay.length - 1].date.slice(0, 10) !== move.date.slice(0, 10)) byDay.push(move);
    if (byDay.length < 2) continue;
    const dates = byDay.map((move) => move.date.slice(0, 10));
    const intervals = dates.slice(1).map((date, index) => days(dates[index], date));
    const found = classifyCadence(intervals);
    if (!found) continue;
    const { cadence, consistency } = found;
    const frequent = cadence === 'weekly' || cadence === 'monthly' || cadence === 'variable';
    if (frequent && byDay.length < 3) continue;
    const amounts = byDay.map((move) => r2(move.eur));
    const amount = r2(median(amounts));
    const intervalDays = Math.round(median(intervals));
    const [direction, key] = [groupKey.startsWith('in:') ? 'in' as const : 'out' as const, groupKey.slice(groupKey.indexOf(':') + 1)];
    const lastDate = dates[dates.length - 1];
    const limitations: string[] = [];
    let level: Evidence = byDay.length >= 6 && consistency >= 0.8 ? 'alta' : byDay.length >= 3 ? 'media' : 'baja';
    if (!frequent && byDay.length < 3) { level = 'baja'; limitations.push('Solo dos cobros: puede ser casualidad'); }
    if (consistency < 0.8) limitations.push('Algún intervalo no encaja con la frecuencia');
    const fixed = matchFixed(key, direction, amount, lastDate, cadence, options.fixed);
    const decision = options.decisions?.[`${direction}:${key}`];
    const status: RecurringStatus = fixed ? 'fixed' : decision === 'dismissed' ? 'dismissed' : decision === 'confirmed' ? 'confirmed' : level === 'baja' ? 'unconfirmed' : 'possible';
    const categories = new Map<string, number>();
    for (const move of byDay) categories.set(move.category, (categories.get(move.category) || 0) + 1);
    const category = [...categories.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const cost = costOf(cadence, amount, intervalDays);
    out.push({
      key: `${direction}:${key}`,
      name: merchantLabel(key),
      direction,
      cadence,
      intervalDays,
      amount,
      amountMin: Math.min(...amounts),
      amountMax: Math.max(...amounts),
      variableAmount: cv(amounts) > 0.05,
      count: byDay.length,
      firstDate: dates[0],
      lastDate,
      nextEstimated: nextOf(cadence, lastDate, intervalDays),
      monthly: cost.monthly,
      annual: cost.annual,
      accounts: [...new Set(byDay.map((move) => move.accountId))],
      category,
      status,
      fixedId: fixed ? `${fixed.planId}:${fixed.id}` : null,
      evidence: { level, occurrences: byDay.length, consistency, from: dates[0], to: lastDate, dates: dates.slice(-12), amounts: amounts.slice(-12), limitations },
    });
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}

/** Cambios relevantes de las series (nada se afirma como cancelado). */
export function recurringChanges(series: RecurringSeries[], moves: PfMove[], today: string, budgets: { category: string; amount: number }[] = []): RecurringChange[] {
  const out: RecurringChange[] = [];
  for (const row of series) {
    if (row.status === 'dismissed') continue;
    const amounts = row.evidence.amounts;
    const previous = amounts.slice(0, -1);
    const last = amounts[amounts.length - 1];
    if (previous.length >= 2 && cv(previous) <= 0.05) {
      const base = median(previous);
      if (last - base >= Math.max(0.5, base * 0.05)) {
        out.push({
          key: `price:${row.key}:${row.lastDate}`, kind: 'price-increase', seriesKey: row.key,
          title: `${row.name}: el importe ha subido`,
          detail: `El último cargo (${dayText(row.lastDate)}) fue de ${eurText(last)} frente a ${eurText(base)} habituales.`,
          impactMonthly: row.cadence === 'monthly' ? r2(last - base) : null,
          evidence: [`${plural(previous.length, 'cargo anterior', 'cargos anteriores')} de ${eurText(base)}`],
        });
      }
    }
    if (days(row.firstDate, today) <= Math.max(100, row.intervalDays * 3 + 10) && row.count >= 3 && row.status === 'possible') {
      out.push({
        key: `new:${row.key}`, kind: 'new', seriesKey: row.key,
        title: `Posible nueva recurrencia: ${row.name}`,
        detail: `${plural(row.count, 'cargo', 'cargos')} desde el ${dayText(row.firstDate)}, ${CADENCE_LABEL[row.cadence].toLowerCase()}, unos ${eurText(row.amount)}.`,
        impactMonthly: row.monthly, evidence: row.evidence.dates.map((date) => `Cargo el ${date}`),
      });
    }
    const silence = days(row.lastDate, today);
    if (silence > row.intervalDays * 1.6 && row.count >= 3 && row.status !== 'fixed') {
      out.push({
        key: `not-seen:${row.key}:${row.lastDate}`, kind: 'not-seen', seriesKey: row.key,
        title: `${row.name}: sin cargos recientes`,
        detail: `No hay cargos desde el ${dayText(row.lastDate)} (lo habitual es cada ${row.intervalDays} días). Puede que se haya cambiado de cuenta o de forma de pago: Balance no sabe si se ha dado de baja.`,
        impactMonthly: null, evidence: [`Último cargo: ${dayText(row.lastDate)}`],
      });
    }
    const recent = row.evidence.dates.slice(-3);
    const lastIntervals = recent.slice(1).map((date, index) => days(recent[index], date));
    if (row.cadence !== 'variable' && lastIntervals.length === 2 && row.count >= 5) {
      const [low, high] = BANDS[row.cadence];
      if (lastIntervals.every((gap) => gap < low * 0.8 || gap > high * 1.25) && row.evidence.consistency >= 0.6) {
        out.push({
          key: `freq:${row.key}:${row.lastDate}`, kind: 'frequency-change', seriesKey: row.key,
          title: `${row.name}: cambio de frecuencia`,
          detail: `Los dos últimos intervalos (${lastIntervals.join(' y ')} días) no encajan con la frecuencia ${CADENCE_LABEL[row.cadence].toLowerCase()} anterior.`,
          impactMonthly: null, evidence: recent.map((date) => `Cargo el ${date}`),
        });
      }
    }
    const budget = budgets.find((item) => item.category && row.category && item.category.toLowerCase() === row.category.toLowerCase());
    if (budget && row.direction === 'out' && budget.amount > 0 && row.monthly / budget.amount >= 0.25) {
      out.push({
        key: `budget:${row.key}:${budget.category}`, kind: 'budget-weight', seriesKey: row.key,
        title: `${row.name} pesa en el presupuesto de ${budget.category}`,
        detail: `Unos ${eurText(row.monthly)} al mes de un presupuesto de ${eurText(budget.amount)} (${Math.round((row.monthly / budget.amount) * 100)} %).`,
        impactMonthly: row.monthly, evidence: [`Coste mensual equivalente: ${eurText(row.monthly)}`],
      });
    }
  }
  // Cobros repetidos: mismo comercio e importe en dos días o menos, dentro de una serie mensual o más lenta.
  const monthlyKeys = new Set(series.filter((row) => row.cadence !== 'weekly' && row.cadence !== 'variable').map((row) => row.key));
  const seen = new Map<string, PfMove & { eur: number }>();
  for (const move of [...moves].filter(usable).sort((a, b) => a.date.localeCompare(b.date))) {
    const key = `${move.cls === 'income' ? 'in' : 'out'}:${merchantKey(move.description || '')}`;
    if (!monthlyKeys.has(key) || days(move.date.slice(0, 10), today) > 60) continue;
    const before = seen.get(key);
    if (before && Math.abs(before.eur - move.eur) < 0.01 && days(before.date.slice(0, 10), move.date.slice(0, 10)) <= 2) {
      const name = series.find((row) => row.key === key)?.name || key;
      out.push({
        key: `dup:${key}:${move.date.slice(0, 10)}`, kind: 'duplicate-charge', seriesKey: key,
        title: `${name}: dos cargos casi seguidos`,
        detail: `Dos cargos de ${eurText(move.eur)} el ${dayText(before.date)} y el ${dayText(move.date)}. Puede ser correcto (por ejemplo, dos servicios); revísalo con tu banco si no lo reconoces.`,
        impactMonthly: null, evidence: [before.id, move.id].map((id) => `Movimiento ${id}`),
      });
    }
    seen.set(key, move);
  }
  return out;
}

/* ───────────── Oportunidades de ahorro (informativas) ───────────── */

const SERVICE_GROUPS: { group: string; words: string[] }[] = [
  { group: 'vídeo en streaming', words: ['netflix', 'hbo', 'max', 'disney', 'prime video', 'primevideo', 'filmin', 'movistar', 'dazn', 'skyshowtime', 'apple tv', 'atresplayer'] },
  { group: 'música', words: ['spotify', 'apple music', 'deezer', 'tidal', 'youtube music', 'amazon music'] },
  { group: 'almacenamiento en la nube', words: ['icloud', 'google one', 'dropbox', 'onedrive', 'mega'] },
  { group: 'gimnasio', words: ['gym', 'gimnasio', 'basic fit', 'basicfit', 'mcfit', 'altafit', 'synergym', 'dir', 'viva gym', 'vivagym'] },
];

export interface SavingsView {
  /** Solo suscripciones: fijos marcados como suscripción y pagos repetidos de servicios conocidos o de la categoría Suscripciones. */
  subscriptionsMonthly: number;
  subscriptionsAnnual: number;
  /** Todos los pagos repetidos detectados (alquiler, compras habituales…) más las suscripciones fijas. */
  recurringMonthly: number;
  recurringAnnual: number;
  increases: RecurringChange[];
  /** Categoría con más gasto recurrente y su parte del total recurrente. */
  concentration: { category: string; monthly: number; share: number } | null;
  overlaps: { group: string; services: string[]; monthly: number }[];
  /** Impacto hipotético de quitar cada serie: lo que dejaría de salir al año. */
  removal: { key: string; name: string; annual: number }[];
  notes: string[];
}

/** Coincidencia por palabra completa (no por trozos: «dir» no es «dirección»). */
function hasWord(name: string, words: string[]): boolean {
  const clean = (value: string) => normalizeText(value).replace(/[^a-z0-9ñ]+/g, ' ').trim();
  const text = ` ${clean(name)} `;
  return words.some((word) => text.includes(` ${clean(word)} `));
}

const SUBSCRIPTION_WORDS = SERVICE_GROUPS.flatMap((row) => row.words);

/** Una serie es suscripción si es un servicio conocido o el usuario la tiene en una categoría de suscripciones. */
export function isSubscriptionLike(row: Pick<RecurringSeries, 'name' | 'category'>): boolean {
  return hasWord(row.name, SUBSCRIPTION_WORDS) || /suscrip/i.test(row.category || '');
}

export function savingsView(series: RecurringSeries[], changes: RecurringChange[], fixedSubscriptions: { name: string; monthly: number; annual: number }[]): SavingsView {
  const detected = series.filter((row) => row.direction === 'out' && (row.status === 'possible' || row.status === 'confirmed'));
  const fixedMonthly = fixedSubscriptions.reduce((sum, row) => sum + row.monthly, 0);
  const monthly = r2(detected.filter(isSubscriptionLike).reduce((sum, row) => sum + row.monthly, 0) + fixedMonthly);
  const recurringMonthly = r2(detected.reduce((sum, row) => sum + row.monthly, 0) + fixedMonthly);
  const byCategory = new Map<string, number>();
  for (const row of series.filter((item) => item.direction === 'out' && item.status !== 'dismissed')) byCategory.set(row.category || 'Sin categoría', (byCategory.get(row.category || 'Sin categoría') || 0) + row.monthly);
  const total = [...byCategory.values()].reduce((sum, value) => sum + value, 0);
  const top = [...byCategory.entries()].sort((a, b) => b[1] - a[1])[0];
  const overlaps = SERVICE_GROUPS.map(({ group, words }) => {
    const hits = detected.filter((row) => hasWord(row.name, words));
    const fixedHits = fixedSubscriptions.filter((row) => hasWord(row.name, words));
    return { group, services: [...hits.map((row) => row.name), ...fixedHits.map((row) => row.name)], monthly: r2(hits.reduce((s, r) => s + r.monthly, 0) + fixedHits.reduce((s, r) => s + r.monthly, 0)) };
  }).filter((row) => row.services.length >= 2);
  return {
    subscriptionsMonthly: monthly,
    subscriptionsAnnual: r2(monthly * 12),
    recurringMonthly,
    recurringAnnual: r2(recurringMonthly * 12),
    increases: changes.filter((row) => row.kind === 'price-increase'),
    concentration: top && total > 0 ? { category: top[0], monthly: r2(top[1]), share: Math.round((top[1] / total) * 1000) / 1000 } : null,
    overlaps,
    removal: detected.map((row) => ({ key: row.key, name: row.name, annual: row.annual })).sort((a, b) => b.annual - a.annual).slice(0, 10),
    notes: [
      'Información para revisar, no una recomendación: Balance no sabe si un servicio te compensa.',
      'Balance no cancela ni da de baja nada; el impacto de quitar un gasto es hipotético.',
    ],
  };
}
