/**
 * 5.C — Balance Personal Finance (cálculo puro). Usa la clasificación única de `flows.ts`.
 * Reglas (D109):
 *  - Todo se cuenta por la fecha contable del movimiento (también los agrupados de la Entrada rápida, sin repartir).
 *  - Gasto del periodo = gastos − devoluciones; ahorro = ingresos ordinarios − gasto del periodo. Transferencias,
 *    compras de inversión, correcciones de saldo, financiación y rendimientos de inversión no son consumo ni renta.
 *  - Tasa de ahorro solo con ingresos positivos. Comparaciones con un mes en curso, a misma fecha (días 1…N).
 *  - Lo previsto (recurrencias, suscripciones) nunca se mezcla con lo registrado.
 */
import { roundMoney } from './finance.js';
import { shareOf } from './contracts.js';
import { isOrdinary, type FlowClass } from './flows.js';

export interface PfMove {
  id: string;
  type: string;
  date: string;
  /** En euros; null si no se puede convertir (queda fuera y se cuenta como dato que falta). */
  eur: number | null;
  category: string;
  accountId: string;
  cls: FlowClass;
  /** Traspasos con inversión: +1 si sale de tu dinero hacia invertir, −1 si vuelve. */
  investDirection?: 1 | -1 | 0;
  period?: { kind: string; from: string; to: string } | null;
  description?: string;
  /** Significado financiero (explícito o deducido) y si conviene confirmarlo. */
  kind?: string;
  review?: boolean;
}

export interface CategoryNode {
  name: string;
  parent: string | null;
  kind: 'expense' | 'income' | 'both';
  archived: boolean;
  /** 5.D: gasto esencial (lo marca el usuario; algunas de serie vienen marcadas). */
  essential?: boolean;
}

/** Clave de comparación: sin mayúsculas, acentos ni espacios de más. «Alimentación » = «alimentacion». */
export function categoryKey(name: string | null | undefined): string {
  return (name || '').normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function monthBounds(month: string): { from: string; to: string; days: number } {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(days).padStart(2, '0')}`, days };
}

export function shiftMonth(month: string, steps: number): string {
  const [y, m] = month.split('-').map(Number);
  const index = y * 12 + (m - 1) + steps;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** Categoría principal: la madre si es una subcategoría conocida; si no, ella misma. */
export function rootCategory(name: string, categories: CategoryNode[]): string {
  const key = categoryKey(name);
  const node = categories.find((item) => categoryKey(item.name) === key);
  return node?.parent ? node.parent : name.trim() || 'Sin categoría';
}

export interface Bucket {
  key: string;
  label: string;
  eur: number;
  share: number | null;
  count: number;
  grouped: number;
}

export interface Summary {
  month: string;
  from: string;
  to: string;
  /** El mes ya terminó (respecto a hoy). */
  complete: boolean;
  elapsedDays: number;
  days: number;
  income: number;
  expenses: number;
  refunds: number;
  /** Gastos − devoluciones. */
  spending: number;
  savings: number;
  /** Ahorro / ingresos. null si no hay ingresos positivos. */
  savingsRate: number | null;
  /** Dinero puesto en inversiones (neto) desde tus cuentas. */
  invested: number;
  investmentIncome: number;
  financing: number;
  internal: { count: number; eur: number };
  adjustments: { count: number };
  byCategory: Bucket[];
  incomeByCategory: Bucket[];
  groupedCount: number;
  unknown: number;
}

function bucketList(map: Map<string, { label: string; eur: number; count: number; grouped: number }>, total: number): Bucket[] {
  return [...map.entries()]
    .map(([key, row]) => ({ key, label: row.label, eur: roundMoney(row.eur), share: shareOf(row.eur, total), count: row.count, grouped: row.grouped }))
    .filter((row) => Math.abs(row.eur) > 0.004 || row.count > 0)
    .sort((a, b) => b.eur - a.eur);
}

function addBucket(map: Map<string, { label: string; eur: number; count: number; grouped: number }>, label: string, eur: number, grouped: boolean) {
  const key = categoryKey(label) || 'sin categoria';
  const row = map.get(key) || { label, eur: 0, count: 0, grouped: 0 };
  row.eur = roundMoney(row.eur + eur);
  row.count += 1;
  if (grouped) row.grouped += 1;
  map.set(key, row);
}

/** Resumen de un tramo [from, to] (por defecto, un mes). Las categorías se agrupan por su categoría principal. */
export function summarize(moves: PfMove[], range: { month: string; from: string; to: string; days: number }, today: string, categories: CategoryNode[] = []): Summary {
  let income = 0;
  let expenses = 0;
  let refunds = 0;
  let invested = 0;
  let investmentIncome = 0;
  let financing = 0;
  let unknown = 0;
  let groupedCount = 0;
  const internal = { count: 0, eur: 0 };
  const adjustments = { count: 0 };
  const byCategory = new Map<string, { label: string; eur: number; count: number; grouped: number }>();
  const incomeByCategory = new Map<string, { label: string; eur: number; count: number; grouped: number }>();
  for (const move of moves) {
    const day = move.date.slice(0, 10);
    if (day < range.from || day > range.to) continue;
    if (move.cls === 'adjustment') {
      adjustments.count += 1;
      continue;
    }
    if (move.eur == null) {
      unknown += 1;
      continue;
    }
    const eur = move.eur;
    const grouped = Boolean(move.period?.kind);
    const label = rootCategory(move.category || '', categories);
    switch (move.cls) {
      case 'income':
        income = roundMoney(income + eur);
        addBucket(incomeByCategory, label, eur, grouped);
        break;
      case 'expense':
        expenses = roundMoney(expenses + eur);
        addBucket(byCategory, label, eur, grouped);
        if (grouped) groupedCount += 1;
        break;
      case 'refund':
        refunds = roundMoney(refunds + eur);
        // La devolución resta del gasto de su categoría (sin la palabra «devolución», p. ej. «Devolución · Ropa»).
        addBucket(byCategory, label.replace(/^(devoluci[oó]n|reembolso)\s*[·:-]?\s*/i, '') || 'Sin categoría', -eur, false);
        break;
      case 'financing':
        financing = roundMoney(financing + eur);
        break;
      case 'investment':
        invested = roundMoney(invested + (move.investDirection ?? 0) * eur);
        break;
      case 'investment_income':
        investmentIncome = roundMoney(investmentIncome + eur);
        break;
      case 'internal':
        internal.count += 1;
        internal.eur = roundMoney(internal.eur + eur);
        break;
      default:
        break;
    }
  }
  const spending = roundMoney(expenses - refunds);
  const savings = roundMoney(income - spending);
  const complete = today > range.to;
  const elapsed = complete ? range.days : Math.max(0, Math.min(range.days, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86_400_000) + 1));
  return {
    month: range.month,
    from: range.from,
    to: range.to,
    complete,
    elapsedDays: elapsed,
    days: range.days,
    income,
    expenses,
    refunds,
    spending,
    savings,
    savingsRate: income > 0 ? shareOf(savings, income) : null,
    invested,
    investmentIncome,
    financing,
    internal,
    adjustments,
    byCategory: bucketList(byCategory, spending),
    incomeByCategory: bucketList(incomeByCategory, income),
    groupedCount,
    unknown,
  };
}

export function monthSummary(moves: PfMove[], month: string, today: string, categories: CategoryNode[] = []): Summary {
  return summarize(moves, { month, ...monthBounds(month) }, today, categories);
}

export interface BudgetInput {
  id: string;
  category: string;
  amount: number;
  from: string;
  to: string | null;
}

export interface BudgetStatus {
  id: string;
  category: string;
  amount: number;
  spent: number;
  remaining: number;
  used: number | null;
  over: boolean;
  overBy: number;
}

/** El presupuesto de una categoría cubre también sus subcategorías. Solo cuenta gasto ordinario neto de devoluciones. */
export function budgetStatus(budgets: BudgetInput[], summary: Summary, categories: CategoryNode[]): BudgetStatus[] {
  return budgets
    .filter((budget) => budget.from <= summary.month && (!budget.to || budget.to >= summary.month))
    .map((budget) => {
      const key = categoryKey(rootCategory(budget.category, categories));
      const spent = roundMoney(summary.byCategory.filter((row) => row.key === key).reduce((sum, row) => sum + row.eur, 0));
      const remaining = roundMoney(budget.amount - spent);
      return {
        id: budget.id,
        category: budget.category,
        amount: budget.amount,
        spent,
        remaining,
        used: shareOf(spent, budget.amount),
        over: spent > budget.amount + 0.004,
        overBy: spent > budget.amount ? roundMoney(spent - budget.amount) : 0,
      };
    });
}

export interface Comparison {
  /** 'same-days' si el mes actual está en curso (se compara con los mismos días del anterior). */
  basis: 'full' | 'same-days';
  current: Summary;
  previous: Summary;
  spendingDelta: number;
  incomeDelta: number;
  savingsDelta: number;
  movers: { key: string; label: string; current: number; previous: number; delta: number }[];
  /** Mayor gasto suelto del mes y si explica por sí solo al menos la mitad de la subida. */
  largest: { description: string; category: string; eur: number; explainsIncrease: boolean } | null;
}

export function compareMonths(moves: PfMove[], month: string, today: string, categories: CategoryNode[] = []): Comparison {
  const current = monthSummary(moves, month, today, categories);
  const previousMonth = shiftMonth(month, -1);
  const bounds = monthBounds(previousMonth);
  const sameDays = !current.complete;
  const previous = sameDays
    ? summarize(moves, { month: previousMonth, from: bounds.from, to: `${previousMonth}-${String(Math.min(bounds.days, Math.max(1, current.elapsedDays))).padStart(2, '0')}`, days: bounds.days }, today, categories)
    : summarize(moves, { month: previousMonth, ...bounds }, today, categories);
  const keys = new Set([...current.byCategory.map((row) => row.key), ...previous.byCategory.map((row) => row.key)]);
  const movers = [...keys]
    .map((key) => {
      const now = current.byCategory.find((row) => row.key === key);
      const before = previous.byCategory.find((row) => row.key === key);
      return { key, label: now?.label || before?.label || key, current: now?.eur ?? 0, previous: before?.eur ?? 0, delta: roundMoney((now?.eur ?? 0) - (before?.eur ?? 0)) };
    })
    .filter((row) => Math.abs(row.delta) > 0.004)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 5);
  const spendingDelta = roundMoney(current.spending - previous.spending);
  let largest: Comparison['largest'] = null;
  for (const move of moves) {
    const day = move.date.slice(0, 10);
    if (move.cls !== 'expense' || move.eur == null || day < current.from || day > current.to) continue;
    if (!largest || move.eur > largest.eur) largest = { description: move.description || move.category || 'Gasto', category: move.category || 'Sin categoría', eur: move.eur, explainsIncrease: false };
  }
  if (largest) largest.explainsIncrease = spendingDelta > 0 && largest.eur >= spendingDelta * 0.5;
  return {
    basis: sameDays ? 'same-days' : 'full',
    current,
    previous,
    spendingDelta,
    incomeDelta: roundMoney(current.income - previous.income),
    savingsDelta: roundMoney(current.savings - previous.savings),
    movers,
    largest,
  };
}

export function evolution(moves: PfMove[], month: string, months: number, today: string): { month: string; income: number; spending: number; savings: number; complete: boolean }[] {
  const out = [];
  for (let back = months - 1; back >= 0; back -= 1) {
    const key = shiftMonth(month, -back);
    const row = monthSummary(moves, key, today);
    out.push({ month: key, income: row.income, spending: row.spending, savings: row.savings, complete: row.complete });
  }
  return out;
}

/* ───────────── Recurrencias, suscripciones y calendario ───────────── */

export interface FixedItem {
  id: string;
  kind: 'recurring' | 'interval';
  name: string;
  amount: number;
  direction: 'in' | 'out';
  dayOfMonth?: number;
  everyWeeks?: number;
  startDate?: string;
  paidDates: string[];
  skippedDates: string[];
  cancelledFrom: string | null;
}

export type OccurrenceStatus = 'expected' | 'pending' | 'confirmed' | 'skipped' | 'cancelled';

export const OCCURRENCE_LABEL: Record<OccurrenceStatus, string> = {
  expected: 'Previsto',
  pending: 'Pendiente',
  confirmed: 'Confirmado',
  skipped: 'Omitido',
  cancelled: 'Cancelado',
};

function addDaysTo(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Fechas de un fijo entre `from` y `to`, con las mismas reglas que los avisos y la previsión de los planes: mensual el
 * día elegido (o el último del mes si no existe), cada N semanas desde su fecha de inicio, nunca antes de que empiece
 * el plan. Confirmado si está pagado (o marcado en el plan); omitido o cancelado solo dentro de Personal Finance.
 */
export function occurrences(item: FixedItem, planStart: string, settled: Set<string>, from: string, to: string, today: string): { date: string; status: OccurrenceStatus }[] {
  const dates: string[] = [];
  if (item.kind === 'recurring' && item.dayOfMonth) {
    let month = from.slice(0, 7);
    const last = to.slice(0, 7);
    while (month <= last) {
      const { days } = monthBounds(month);
      const date = `${month}-${String(Math.min(Math.max(1, item.dayOfMonth), days)).padStart(2, '0')}`;
      if (date >= from && date <= to && date >= planStart) dates.push(date);
      month = shiftMonth(month, 1);
    }
  } else if (item.kind === 'interval' && item.everyWeeks && item.startDate) {
    const every = Math.max(1, Math.round(item.everyWeeks)) * 7;
    const anchor = item.startDate.slice(0, 10);
    const offset = Math.max(0, Math.ceil(daysBetween(anchor, from) / every));
    for (let date = addDaysTo(anchor, offset * every); date <= to; date = addDaysTo(date, every)) {
      if (date >= from && date >= planStart) dates.push(date);
    }
  }
  return dates.map((date) => {
    const confirmed = item.paidDates.includes(date) || settled.has(`${item.kind}:${item.id}:${date}`);
    let status: OccurrenceStatus = date <= today ? 'pending' : 'expected';
    if (item.cancelledFrom && date >= item.cancelledFrom) status = 'cancelled';
    if (item.skippedDates.includes(date)) status = 'skipped';
    if (confirmed) status = 'confirmed';
    return { date, status };
  });
}

/** Coste equivalente: mensual = importe; cada N semanas = importe × 365,25 / (7·N) al año. Estimación, no pagos hechos. */
export function equivalentCost(item: Pick<FixedItem, 'kind' | 'amount' | 'everyWeeks'>): { monthly: number; annual: number } {
  if (item.kind === 'recurring') return { monthly: roundMoney(item.amount), annual: roundMoney(item.amount * 12) };
  const weeks = Math.max(1, Math.round(item.everyWeeks || 1));
  const annual = (item.amount * 365.25) / (7 * weeks);
  return { monthly: roundMoney(annual / 12), annual: roundMoney(annual) };
}
