/**
 * MACROFASE 05 (E) — Anomalías financieras deterministas, con su contexto y su evidencia.
 *
 *  · Siempre frente a un periodo comparable: meses completos con meses completos; el mes en curso, con los mismos
 *    días de los meses anteriores. Sin historial suficiente (3 meses completos) no se alerta.
 *  · Umbrales para no avisar por variaciones normales (importe mínimo y porcentaje a la vez).
 *  · Se explica qué cambió, frente a qué, con qué datos, sus límites y su impacto. Nunca el motivo.
 *  · Una anomalía no es fraude: lenguaje informativo, sin acusar a comercios ni personas.
 *  · No se repite un hecho que ya avisa otro detector (presupuesto superado, efectivo justo para los pagos).
 */
import { categoryKey, monthBounds, rootCategory, shiftMonth, type CategoryNode, type PfMove } from '../../domain/personal-finance.js';
import { merchantKey } from './merchant.js';
import { untrusted } from '../redact.js';
import type { RecurringChange } from './recurring.js';

export type AnomalyKind =
  | 'category-spike' | 'spending-spike' | 'income-change' | 'liquidity-drop' | 'concentration-rise' | 'wealth-swing'
  | 'recurring-increase' | 'budget-pace' | 'possible-duplicate' | 'incomplete-data';

export interface Anomaly {
  /** Clave del hecho (deduplicación: un hecho, un aviso). */
  key: string;
  kind: AnomalyKind;
  title: string;
  what: string;
  comparedTo: string;
  evidence: string[];
  limitations: string[];
  /** Impacto en euros (positivo = más gasto o menos dinero), si se puede cuantificar. */
  impact: number | null;
  level: 'alta' | 'media' | 'baja';
  priority: 1 | 2 | 3;
}

export interface AnomalyInput {
  moves: PfMove[];
  today: string;
  categories: CategoryNode[];
  budgets: { id: string; category: string; amount: number; spent: number; used: number | null; over: boolean }[];
  recurringChanges: RecurringChange[];
  /** Claves de las series recurrentes detectadas (sus cargos repetidos se tratan aparte). */
  recurringKeys?: string[];
  /** Conceptos de cargos periódicos lentos (trimestral o más): no cuentan en las comparaciones de un mes. */
  periodicKeys?: string[];
  /** Fotos diarias: efectivo disponible y patrimonio neto (si existen). */
  snapshots: { day: string; availableEur: number | null; netEur: number | null }[];
  /** Peso de la mayor posición hoy y hace ~90 días (si se conoce). */
  concentration?: { now: number | null; before: number | null; beforeDay: string | null } | null;
  /** Movimientos de este mes sin cambio a euros o sin categoría. */
  quality?: { unknown: number; uncategorized: number; review: number };
}

const r2 = (value: number) => Math.round(value * 100) / 100;
const eur = (value: number) => {
  const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
  return `${rounded.toLocaleString('es-ES', { minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2, maximumFractionDigits: 2 })} €`;
};
const pct = (share: number) => `${Math.round(share * 100)} %`;
const day = (value: string) => value.slice(0, 10);

function spendIn(moves: PfMove[], from: string, to: string, categories: CategoryNode[], category?: string, periodic: Set<string> = new Set()): number {
  let total = 0;
  for (const move of moves) {
    const d = day(move.date);
    if (d < from || d > to || move.eur == null) continue;
    if (move.cls !== 'expense' && move.cls !== 'refund') continue;
    // Cargos periódicos conocidos (anuales, semestrales, trimestrales): son esperados, no una anomalía del mes.
    if (periodic.size && periodic.has(merchantKey(move.description || ''))) continue;
    if (category && categoryKey(rootCategory(move.category || '', categories)) !== category) continue;
    total += move.cls === 'refund' ? -move.eur : move.eur;
  }
  return total;
}

function incomeIn(moves: PfMove[], from: string, to: string): number {
  return moves.filter((move) => move.cls === 'income' && move.eur != null && day(move.date) >= from && day(move.date) <= to).reduce((s, m) => s + (m.eur as number), 0);
}

function sameDays(month: string, daysCount: number): { from: string; to: string } {
  const { from, days } = monthBounds(month);
  const last = Math.min(days, daysCount);
  return { from, to: `${month}-${String(last).padStart(2, '0')}` };
}

export function detectAnomalies(input: AnomalyInput): Anomaly[] {
  const out: Anomaly[] = [];
  const current = input.today.slice(0, 7);
  const elapsed = Number(input.today.slice(8, 10));
  const lastComplete = shiftMonth(current, -1);
  const previous = [1, 2, 3].map((n) => shiftMonth(lastComplete, -n));
  const hasData = (month: string) => { const { from, to } = monthBounds(month); return input.moves.some((move) => day(move.date) >= from && day(move.date) <= to); };
  const history = previous.filter(hasData);
  const periodic = new Set(input.periodicKeys || []);

  // 1–2. Gasto (total y por categoría) del último mes completo y del mes en curso (mismos días), frente a la media
  // de los tres meses completos anteriores. Mínimo: tres meses de historial.
  if (history.length === 3 && hasData(lastComplete)) {
    const checks: { label: string; window: (month: string) => { from: string; to: string }; target: string; note: string }[] = [
      { label: 'el mes pasado', window: (month) => { const b = monthBounds(month); return { from: b.from, to: b.to }; }, target: lastComplete, note: 'meses completos' },
    ];
    if (elapsed >= 10) checks.push({ label: 'este mes hasta hoy', window: (month) => sameDays(month, elapsed), target: current, note: `los mismos ${elapsed} primeros días` });
    const keys = new Set<string>();
    for (const move of input.moves) if (move.cls === 'expense') keys.add(categoryKey(rootCategory(move.category || '', input.categories)));
    for (const check of checks) {
      const base = (category?: string) => (check.target === current ? [lastComplete, ...previous.slice(0, 2)] : previous).map((month) => { const w = check.window(month); return spendIn(input.moves, w.from, w.to, input.categories, category, periodic); });
      const now = (category?: string) => { const w = check.window(check.target); return spendIn(input.moves, w.from, w.to, input.categories, category, periodic); };
      const totalNow = now();
      const totalBase = base();
      const mean = totalBase.reduce((s, v) => s + v, 0) / 3;
      if (mean > 0 && totalNow - mean >= Math.max(150, mean * 0.25)) {
        out.push({
          key: `spend:${check.target}${check.target === current ? ':parcial' : ''}`,
          kind: 'spending-spike', priority: 2, level: 'media',
          title: `Gasto ${check.label} por encima de lo habitual`,
          what: `Has gastado ${eur(totalNow)} ${check.label}, ${eur(totalNow - mean)} más que la media (${eur(mean)}).`,
          comparedTo: `Media de los tres meses comparables anteriores (${check.note})`,
          evidence: totalBase.map((value, index) => `Periodo comparable ${index + 1}: ${eur(value)}`),
          limitations: ['No incluye la razón: puede ser un gasto previsto o puntual', ...(periodic.size ? ['No cuenta cargos anuales, semestrales o trimestrales ya conocidos'] : [])],
          impact: r2(totalNow - mean),
        });
      }
      for (const key of keys) {
        if (!key) continue;
        const values = base(key);
        const present = values.filter((value) => value > 0).length;
        const avg = values.reduce((s, v) => s + v, 0) / 3;
        const value = now(key);
        if (present < 2 || avg <= 0) continue;
        if (value - avg >= Math.max(60, avg * 0.4)) {
          const label = input.categories.find((item) => categoryKey(item.name) === key)?.name || key;
          out.push({
            key: `cat:${key}:${check.target}${check.target === current ? ':parcial' : ''}`,
            kind: 'category-spike', priority: 3, level: present === 3 ? 'media' : 'baja',
            title: `${untrusted(label, 40)}: más gasto de lo habitual`,
            what: `El gasto en ${untrusted(label, 40)} ${check.label} (${eur(value)}) supera en ${eur(value - avg)} el promedio de los tres periodos comparables anteriores (${eur(avg)}).`,
            comparedTo: `Promedio de ${check.note} de los tres meses anteriores`,
            evidence: values.map((amount, index) => `Periodo ${index + 1}: ${eur(amount)}`),
            limitations: [...(present < 3 ? ['La categoría no aparece en todos los meses comparables'] : []), ...(periodic.size ? ['No cuenta cargos anuales, semestrales o trimestrales ya conocidos'] : [])],
            impact: r2(value - avg),
          });
        }
      }
    }
  }

  // 3. Ingresos del último mes completo frente a la media de los tres anteriores (solo ingresos ordinarios).
  if (history.length === 3) {
    const values = previous.map((month) => { const b = monthBounds(month); return incomeIn(input.moves, b.from, b.to); });
    const mean = values.reduce((s, v) => s + v, 0) / 3;
    const b = monthBounds(lastComplete);
    const value = incomeIn(input.moves, b.from, b.to);
    if (mean > 0 && Math.abs(value - mean) >= Math.max(200, mean * 0.25) && values.every((v) => v > 0)) {
      out.push({
        key: `income:${lastComplete}`, kind: 'income-change', priority: 2, level: 'media',
        title: value < mean ? 'Ingresos del mes pasado más bajos de lo habitual' : 'Ingresos del mes pasado más altos de lo habitual',
        what: `Ingresos ordinarios de ${lastComplete}: ${eur(value)} frente a una media de ${eur(mean)}.`,
        comparedTo: 'Media de los tres meses completos anteriores',
        evidence: values.map((amount, index) => `${previous[index]}: ${eur(amount)}`),
        limitations: ['Un cobro puede haberse registrado en otro mes', 'Los traspasos entre tus cuentas no cuentan como ingreso'],
        impact: r2(mean - value),
      });
    }
  }

  // 4 y 6. Efectivo disponible y patrimonio neto: últimos 30 días frente a la foto de hace 30 días.
  const snaps = [...input.snapshots].sort((a, b) => a.day.localeCompare(b.day));
  const latest = snaps[snaps.length - 1];
  const monthAgo = latest ? [...snaps].reverse().find((row) => row.day <= new Date(Date.parse(`${latest.day}T00:00:00Z`) - 28 * 86_400_000).toISOString().slice(0, 10)) : undefined;
  if (latest && monthAgo && latest.availableEur != null && monthAgo.availableEur != null && monthAgo.availableEur > 0) {
    const drop = monthAgo.availableEur - latest.availableEur;
    if (drop >= Math.max(500, monthAgo.availableEur * 0.25)) {
      out.push({
        key: `liquidity:${latest.day.slice(0, 7)}`, kind: 'liquidity-drop', priority: 2, level: 'media',
        title: 'Menos efectivo disponible que hace un mes',
        what: `Tu efectivo disponible ha bajado de ${eur(monthAgo.availableEur)} (${monthAgo.day}) a ${eur(latest.availableEur)} (${latest.day}).`,
        comparedTo: 'Foto diaria de hace un mes',
        evidence: [`Foto del ${monthAgo.day}`, `Foto del ${latest.day}`],
        limitations: ['Incluye traspasos a inversión o ahorro: que baje el efectivo no significa que se haya gastado'],
        impact: r2(drop),
      });
    }
  }
  if (snaps.length >= 90 && latest?.netEur != null && monthAgo?.netEur != null) {
    // Variación típica de 30 días en el historial: solo se señala si es mucho mayor que la habitual.
    const changes: number[] = [];
    for (let index = 30; index < snaps.length; index += 15) {
      const a = snaps[index - 30].netEur;
      const b = snaps[index].netEur;
      if (a != null && b != null) changes.push(Math.abs(b - a));
    }
    const typical = changes.length >= 4 ? changes.sort((x, y) => x - y)[Math.floor(changes.length / 2)] : null;
    const change = latest.netEur - monthAgo.netEur;
    if (typical != null && Math.abs(change) >= Math.max(1000, typical * 2.5)) {
      out.push({
        key: `wealth:${latest.day.slice(0, 7)}`, kind: 'wealth-swing', priority: 3, level: 'baja',
        title: change < 0 ? 'Bajada de patrimonio mayor de lo habitual' : 'Subida de patrimonio mayor de lo habitual',
        what: `Tu patrimonio neto ha cambiado ${change < 0 ? '−' : '+'}${eur(Math.abs(change))} en un mes; lo habitual en tu historial es unos ${eur(typical)}.`,
        comparedTo: 'Variación mediana de 30 días en tus fotos diarias',
        evidence: [`${monthAgo.day}: ${eur(monthAgo.netEur)}`, `${latest.day}: ${eur(latest.netEur)}`],
        limitations: ['Mezcla movimientos de dinero y cambios de valoración (mercado, tasaciones)'],
        impact: r2(-change),
      });
    }
  }

  // 5. Concentración creciente de la cartera.
  const conc = input.concentration;
  if (conc?.now != null && conc.before != null && conc.now - conc.before >= 0.1 && conc.now >= 0.4) {
    out.push({
      key: `concentration:${input.today.slice(0, 7)}`, kind: 'concentration-rise', priority: 3, level: 'media',
      title: 'Tu cartera está más concentrada',
      what: `La mayor posición pesa ahora el ${pct(conc.now)} del valor de tus posiciones, frente al ${pct(conc.before)} del ${conc.beforeDay}.`,
      comparedTo: 'Primera foto de observaciones de cartera en los últimos 90 días',
      evidence: [`${conc.beforeDay}: ${pct(conc.before)}`, `Hoy: ${pct(conc.now)}`],
      limitations: ['Puede deberse a cambios de precio y no a compras'],
      impact: null,
    });
  }

  // 7. Subidas de recurrentes (de la detección de recurrencias).
  for (const change of input.recurringChanges.filter((row) => row.kind === 'price-increase')) {
    out.push({ key: `recurring:${change.key}`, kind: 'recurring-increase', priority: 3, level: 'media', title: change.title, what: change.detail, comparedTo: 'Cargos anteriores de la misma serie', evidence: change.evidence, limitations: [], impact: change.impactMonthly });
  }

  // 8. Ritmo de presupuesto: no superado todavía (eso ya lo avisa «presupuesto superado») pero a este paso sí.
  const { days } = monthBounds(current);
  for (const budget of input.budgets) {
    if (budget.over || budget.used == null || elapsed < 7 || elapsed >= days) continue;
    const pace = budget.used / (elapsed / days);
    if (budget.used >= 0.6 && pace >= 1.25) {
      out.push({
        key: `budget-pace:${budget.id}:${current}`, kind: 'budget-pace', priority: 2, level: 'media',
        title: `${untrusted(budget.category, 40)}: a este ritmo superarías el presupuesto`,
        what: `Llevas ${eur(budget.spent)} de ${eur(budget.amount)} (${pct(budget.used)}) con el ${pct(elapsed / days)} del mes transcurrido.`,
        comparedTo: 'Gasto lineal del presupuesto a lo largo del mes',
        evidence: [`Día ${elapsed} de ${days}`],
        limitations: ['Supone que el resto del mes se gasta al mismo ritmo'],
        impact: r2(budget.amount * pace - budget.amount),
      });
    }
  }

  // 9. Posibles duplicados: mismo concepto e importe en dos días o menos (últimos 30 días), fuera de series.
  const recurringSeries = new Set([...(input.recurringKeys || []), ...input.recurringChanges.map((row) => row.seriesKey)]);
  const recent = input.moves
    .filter((move) => move.cls === 'expense' && move.eur != null && (Date.parse(`${input.today}T00:00:00Z`) - Date.parse(`${day(move.date)}T00:00:00Z`)) / 86_400_000 <= 30)
    .sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 0; i < recent.length; i += 1) {
    for (let j = i + 1; j < recent.length; j += 1) {
      const a = recent[i];
      const b = recent[j];
      const gap = (Date.parse(`${day(b.date)}T00:00:00Z`) - Date.parse(`${day(a.date)}T00:00:00Z`)) / 86_400_000;
      if (gap > 2) break;
      const desc = (move: PfMove) => (move.description || '').trim().toLowerCase();
      if (a.eur === b.eur && desc(a) && desc(a) === desc(b) && a.accountId === b.accountId && !recurringSeries.has(`out:${merchantKey(a.description || '')}`) && (a.eur as number) >= 5) {
        out.push({
          key: `dup:${a.id}:${b.id}`, kind: 'possible-duplicate', priority: 2, level: 'baja',
          title: 'Dos gastos iguales casi seguidos',
          what: `Dos gastos de ${eur(a.eur as number)} con el mismo concepto («${untrusted(a.description || '', 40)}») el ${day(a.date)} y el ${day(b.date)}.`,
          comparedTo: 'Mismo concepto, importe y cuenta en dos días o menos',
          evidence: [`Movimiento ${a.id}`, `Movimiento ${b.id}`],
          limitations: ['Puede ser correcto (dos compras iguales); compruébalo antes de cambiar nada'],
          impact: a.eur,
        });
      }
    }
  }

  // 10. Datos incompletos del mes en curso.
  const q = input.quality;
  if (q && (q.unknown > 0 || q.uncategorized >= 5 || q.review >= 5)) {
    out.push({
      key: `quality:${current}`, kind: 'incomplete-data', priority: 3, level: 'alta',
      title: 'Datos del mes incompletos',
      what: [q.unknown ? `${q.unknown} movimientos sin cambio a euros` : '', q.uncategorized >= 5 ? `${q.uncategorized} gastos sin categoría` : '', q.review >= 5 ? `${q.review} movimientos por revisar` : ''].filter(Boolean).join(', ') + '.',
      comparedTo: 'Movimientos de este mes',
      evidence: [],
      limitations: ['Las cifras del mes pueden cambiar al completarlos'],
      impact: null,
    });
  }
  return out;
}
