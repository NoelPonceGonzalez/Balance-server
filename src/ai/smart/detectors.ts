/**
 * MACROFASE 04 (D) — Avisos inteligentes: detección determinista sobre el contexto financiero ya validado.
 * Sin IA: la IA solo puede (si el usuario lo activa) reescribir el texto, nunca decidir qué se avisa.
 * Cada candidato lleva una clave de deduplicación estable: el mismo hecho no se avisa dos veces.
 * Nada aquí es una recomendación: se describe un hecho con sus cifras y su fecha.
 */
import { untrusted } from '../redact.js';
import type { FinancialContext } from '../context/types.js';
import { amountFormat } from '../../domain/money-text.js';

export const SMART_CATEGORIES = ['goals', 'budgets', 'liquidity', 'concentration', 'upcoming', 'income', 'savings', 'anomalies', 'recurring', 'summaries'] as const;
/** MACROFASE 05: categorías que salen de la automatización (anomalías, recurrencias) y de los resúmenes periódicos. */
export const EXTRA_CATEGORIES: SmartCategory[] = ['anomalies', 'recurring', 'summaries'];
export type SmartCategory = (typeof SMART_CATEGORIES)[number];

export interface SmartCandidate {
  category: SmartCategory;
  /** Única por usuario y hecho (p. ej. «budget-over:<id>:2026-12»). */
  dedupeKey: string;
  /** 1 = importante, 3 = informativo. */
  priority: 1 | 2 | 3;
  title: string;
  body: string;
  /** Cifras en las que se basa el texto (para comprobar un texto enriquecido). */
  facts: Record<string, number | string | null>;
  url: string;
}

const EUR = amountFormat({ style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const euros = (value: number) => EUR.format(Math.round(value));
const percent = (share: number) => `${Math.round(share * 100)} %`;
const name = (text: string) => untrusted(text, 40) || 'sin nombre';

const MILESTONES = [0.25, 0.5, 0.75, 1];
/** Umbral de concentración: una posición pesa al menos esto del valor conocido de la cartera. */
export const CONCENTRATION_SHARE = 0.5;
/** Un pago previsto cuenta como «grande» si supera esta parte del efectivo disponible o este importe. */
const UPCOMING_SHARE = 0.3;
const UPCOMING_MIN = 500;

export function detect(snap: FinancialContext): SmartCandidate[] {
  const out: SmartCandidate[] = [];
  const month = snap.month.summary.month;
  const asOf = snap.meta.asOf;

  // Objetivos: hitos de progreso (25/50/75/100 %) y objetivos activos por detrás del ritmo.
  for (const goal of snap.planning.goals) {
    if (goal.status !== 'active' && goal.progress.state !== 'reached') continue;
    const pct = goal.progress.pct;
    if (pct != null) {
      const reached = MILESTONES.filter((mark) => pct + 1e-9 >= mark).pop();
      if (reached) {
        out.push({
          category: 'goals', dedupeKey: `goal:${goal.id}:${Math.round(reached * 100)}`, priority: reached === 1 ? 2 : 3,
          title: reached === 1 ? `Objetivo conseguido: ${name(goal.name)}` : `${name(goal.name)}: ${Math.round(reached * 100)} % del objetivo`,
          body: `Llevas ${euros(goal.progress.accumulated ?? 0)} de ${euros(goal.targetAmount)}.`,
          facts: { accumulated: goal.progress.accumulated, target: goal.targetAmount }, url: '/',
        });
      }
    }
    if (goal.status === 'active' && goal.progress.state === 'behind' && goal.progress.requiredMonthly != null) {
      out.push({
        category: 'goals', dedupeKey: `goal-behind:${goal.id}:${month}`, priority: 2,
        title: `${name(goal.name)} va por detrás`,
        body: `Para llegar el ${goal.targetDate} harían falta ${euros(goal.progress.requiredMonthly)} al mes; ahora aportas ${euros(goal.monthlySavings)}.`,
        facts: { required: goal.progress.requiredMonthly, monthly: goal.monthlySavings }, url: '/',
      });
    }
  }

  // Presupuestos: superado, o al 90 % con el mes en curso.
  for (const row of snap.month.budgets) {
    if (row.over) {
      out.push({
        category: 'budgets', dedupeKey: `budget-over:${row.id}:${month}`, priority: 1,
        title: `Presupuesto superado: ${name(row.category)}`,
        body: `Llevas ${euros(row.spent)} de ${euros(row.amount)} este mes (${euros(row.overBy)} por encima).`,
        facts: { spent: row.spent, amount: row.amount, overBy: row.overBy }, url: '/',
      });
    } else if (!snap.month.summary.complete && row.used != null && row.used >= 0.9) {
      out.push({
        category: 'budgets', dedupeKey: `budget-near:${row.id}:${month}`, priority: 2,
        title: `${name(row.category)}: ${percent(row.used)} del presupuesto`,
        body: `Llevas ${euros(row.spent)} de ${euros(row.amount)}; quedan ${euros(row.remaining)} este mes.`,
        facts: { spent: row.spent, amount: row.amount, remaining: row.remaining }, url: '/',
      });
    }
  }

  // Liquidez y próximos pagos (30 días): solo lo previsto o pendiente, nunca hitos de objetivos.
  const available = snap.wealth.view.liquidity.available.eur;
  const in30 = new Date(Date.parse(`${asOf}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const in7 = new Date(Date.parse(`${asOf}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  const expected = snap.commitments.events.filter((row) => (row.status === 'expected' || row.status === 'pending') && row.source !== 'goal-target' && row.date >= asOf);
  const out30 = expected.filter((row) => row.direction === 'out' && row.date <= in30).reduce((sum, row) => sum + row.amount, 0);
  const in30Sum = expected.filter((row) => row.direction === 'in' && row.date <= in30).reduce((sum, row) => sum + row.amount, 0);
  if (available != null && out30 > 0 && available + in30Sum < out30) {
    out.push({
      category: 'liquidity', dedupeKey: `liquidity-short:${asOf.slice(0, 7)}`, priority: 1,
      title: 'Efectivo justo para los próximos pagos',
      body: `En 30 días tienes ${euros(out30)} en pagos previstos y ${euros(available)} disponibles (más ${euros(in30Sum)} de cobros previstos).`,
      facts: { out30, available, in30: in30Sum }, url: '/',
    });
  }
  for (const row of expected) {
    if (row.direction !== 'out' || row.date > in7) continue;
    if (!(row.amount >= UPCOMING_MIN || (available != null && available > 0 && row.amount >= available * UPCOMING_SHARE))) continue;
    const id = (row as { itemId?: string; planId?: string }).itemId ? `${(row as { planId?: string }).planId}:${(row as { itemId?: string }).itemId}` : untrusted(row.name, 40);
    out.push({
      category: 'upcoming', dedupeKey: `upcoming:${id}:${row.date}`, priority: 2,
      title: `Pago previsto: ${name(row.name)}`,
      body: `${euros(row.amount)} el ${row.date}${row.status === 'pending' ? ' (pendiente)' : ''}.`,
      facts: { amount: row.amount, date: row.date }, url: '/',
    });
  }

  // Concentración: una posición pesa al menos la mitad de la cartera (con dos o más posiciones).
  const open = snap.investments.positions.filter((row) => row.quantity > 0 && row.valueEur != null && row.valueEur > 0);
  const total = open.reduce((sum, row) => sum + (row.valueEur as number), 0);
  if (open.length >= 2 && total > 0) {
    const top = [...open].sort((a, b) => (b.valueEur as number) - (a.valueEur as number))[0];
    const share = (top.valueEur as number) / total;
    if (share >= CONCENTRATION_SHARE) {
      out.push({
        category: 'concentration', dedupeKey: `concentration:${top.id}:${Math.floor(share * 10) * 10}`, priority: 3,
        title: `${name(top.name)} pesa el ${percent(share)} de tu cartera`,
        body: `${euros(top.valueEur as number)} de ${euros(total)} en posiciones con valor conocido. Es un dato, no una recomendación.`,
        facts: { value: top.valueEur, total, share: Math.round(share * 1000) / 10 }, url: '/',
      });
    }
  }

  // Ingresos: nuevos cobros de dividendos este año (la clave cambia con el número de cobros).
  if (snap.tax.dividendRows > 0) {
    out.push({
      category: 'income', dedupeKey: `dividends:${snap.tax.year}:${snap.tax.dividendRows}`, priority: 3,
      title: 'Nuevo cobro de dividendos',
      body: `Este año llevas ${euros(snap.tax.dividends)} en dividendos (${snap.tax.dividendRows} cobros) y ${euros(snap.tax.withheld)} retenidos.`,
      facts: { dividends: snap.tax.dividends, rows: snap.tax.dividendRows, withheld: snap.tax.withheld }, url: '/',
    });
  }

  // Ahorro: la capacidad no alcanza para lo comprometido en objetivos.
  const capacity = snap.planning.capacity;
  if (capacity.verdict === 'insufficient' && capacity.historicAverage != null) {
    out.push({
      category: 'savings', dedupeKey: `capacity:insufficient:${month}`, priority: 2,
      title: 'Tu ahorro medio no cubre tus objetivos',
      body: `Ahorras de media ${euros(capacity.historicAverage)} al mes y tus objetivos necesitan ${euros(capacity.requiredMonthly)}.`,
      facts: { average: capacity.historicAverage, required: capacity.requiredMonthly }, url: '/',
    });
  }

  return out;
}
