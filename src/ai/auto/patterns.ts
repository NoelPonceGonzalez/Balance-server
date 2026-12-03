/**
 * MACROFASE 05 (B) — Patrones financieros personales, deterministas y con su evidencia.
 *
 * Reutiliza las definiciones de siempre: el resumen de un tramo es `summarize` (D108; ahorro = ingresos − gasto
 * neto de devoluciones) y la clase de cada movimiento es la del libro (`cls`). Nada de una segunda fórmula.
 * Los meses en curso nunca se comparan con meses completos sin decirlo: las medias usan solo meses completos.
 * Sin probabilidades: niveles de evidencia (alta, media, baja, insuficiente) según cuántas observaciones hay.
 */
import { monthBounds, shiftMonth, summarize, type CategoryNode, type PfMove, type Summary } from '../../domain/personal-finance.js';
import { untrusted } from '../redact.js';
import { merchantKey, merchantLabel } from './merchant.js';
import type { RecurringSeries } from './recurring.js';

export type Level = 'alta' | 'media' | 'baja' | 'insuficiente';

export interface PatternEvidence {
  period: { from: string; to: string };
  observations: number;
  /** Meses completos usados y movimientos sin cambio a euros (fuera del cálculo). */
  coverage: { completeMonths: number; unknownMoves: number };
  dataUsed: string;
  level: Level;
  limitations: string[];
  updatedAt: string;
}

export interface Pattern<T> {
  key: string;
  title: string;
  value: T;
  evidence: PatternEvidence;
}

const r2 = (value: number) => Math.round(value * 100) / 100;
const r3 = (value: number) => Math.round(value * 1000) / 1000;
const avg = (values: number[]) => (values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0);
const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const levelOf = (months: number, needed = 6): Level => (months >= needed ? 'alta' : months >= 3 ? 'media' : months >= 1 ? 'baja' : 'insuficiente');

export interface PatternInput {
  moves: PfMove[];
  today: string;
  categories: CategoryNode[];
  recurring: RecurringSeries[];
  /** Meses completos que se miran hacia atrás (máximo 24). */
  months?: number;
}

/** Meses completos (YYYY-MM) anteriores al actual, del más antiguo al más reciente, con algo registrado. */
export function completeMonths(moves: PfMove[], today: string, count: number): string[] {
  const current = today.slice(0, 7);
  const months = Array.from({ length: count }, (_, index) => shiftMonth(current, -(count - index)));
  return months.filter((month) => {
    const { from, to } = monthBounds(month);
    return moves.some((move) => move.date.slice(0, 10) >= from && move.date.slice(0, 10) <= to);
  });
}

export function monthSummaries(moves: PfMove[], months: string[], today: string, categories: CategoryNode[]): Summary[] {
  return months.map((month) => {
    const range = monthBounds(month);
    return summarize(moves, { month, ...range }, today, categories);
  });
}

export interface SpendingPatterns {
  habitual: Pattern<{ category: string; monthly: number; months: number }[]>;
  merchants: Pattern<{ name: string; count: number; total: number; average: number }[]>;
  weekdays: Pattern<{ day: string; share: number }[]>;
  monthParts: Pattern<{ part: string; share: number }[]>;
  concentration: Pattern<{ top3Share: number; categories: string[] } | null>;
  seasonality: Pattern<{ month: string; category: string; vsAverage: number }[] | null>;
  extraordinary: Pattern<{ date: string; category: string; amount: number; description: string }[]>;
  trend: Pattern<{ last3: number; previous3: number; change: number | null } | null>;
}

const WEEKDAYS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];

export function spendingPatterns(input: PatternInput): SpendingPatterns {
  const count = Math.min(24, Math.max(3, input.months ?? 12));
  const months = completeMonths(input.moves, input.today, count);
  const sums = monthSummaries(input.moves, months, input.today, input.categories);
  const period = { from: months.length ? monthBounds(months[0]).from : input.today, to: months.length ? monthBounds(months[months.length - 1]).to : input.today };
  const unknown = sums.reduce((s, row) => s + row.unknown, 0);
  const evidence = (observations: number, dataUsed: string, needed = 6, extra: string[] = []): PatternEvidence => ({
    period, observations, coverage: { completeMonths: months.length, unknownMoves: unknown }, dataUsed, level: levelOf(months.length, needed),
    limitations: [...(months.length < 3 ? ['Menos de tres meses completos: es pronto para hablar de patrón'] : []), ...(unknown ? [`${unknown === 1 ? '1 movimiento sin cambio a euros queda fuera' : `${unknown} movimientos sin cambio a euros quedan fuera`}`] : []), ...extra],
    updatedAt: input.today,
  });
  const inRange = input.moves.filter((move) => move.date.slice(0, 10) >= period.from && move.date.slice(0, 10) <= period.to && move.cls === 'expense' && move.eur != null) as (PfMove & { eur: number })[];

  // Categorías habituales: aparecen en al menos la mitad de los meses completos.
  const presence = new Map<string, { label: string; months: number; total: number }>();
  for (const row of sums) {
    for (const bucket of row.byCategory) {
      if (bucket.eur <= 0) continue;
      const item = presence.get(bucket.key) || { label: bucket.label, months: 0, total: 0 };
      item.months += 1;
      item.total += bucket.eur;
      presence.set(bucket.key, item);
    }
  }
  const habitual = [...presence.values()]
    .filter((item) => months.length > 0 && item.months >= Math.max(2, Math.ceil(months.length / 2)))
    .map((item) => ({ category: untrusted(item.label, 40), monthly: r2(item.total / months.length), months: item.months }))
    .sort((a, b) => b.monthly - a.monthly)
    .slice(0, 8);

  // Comercios frecuentes (últimos 6 meses completos).
  const sixFrom = months.length ? monthBounds(months[Math.max(0, months.length - 6)]).from : input.today;
  const byMerchant = new Map<string, { count: number; total: number }>();
  for (const move of inRange.filter((item) => item.date >= sixFrom)) {
    const key = merchantKey(move.description || '');
    if (!key) continue;
    const item = byMerchant.get(key) || { count: 0, total: 0 };
    item.count += 1;
    item.total += move.eur;
    byMerchant.set(key, item);
  }
  const merchants = [...byMerchant.entries()]
    .filter(([, item]) => item.count >= 3)
    .map(([key, item]) => ({ name: merchantLabel(key), count: item.count, total: r2(item.total), average: r2(item.total / item.count) }))
    .sort((a, b) => b.count - a.count || b.total - a.total)
    .slice(0, 10);

  // Reparto semanal y dentro del mes (por importe de gasto ordinario).
  const weekday = Array(7).fill(0);
  const parts = [0, 0, 0];
  let spent = 0;
  for (const move of inRange) {
    const d = new Date(`${move.date.slice(0, 10)}T00:00:00Z`);
    weekday[(d.getUTCDay() + 6) % 7] += move.eur;
    const dom = d.getUTCDate();
    parts[dom <= 10 ? 0 : dom <= 20 ? 1 : 2] += move.eur;
    spent += move.eur;
  }
  const weekdays = spent > 0 ? WEEKDAYS.map((day, index) => ({ day, share: r3(weekday[index] / spent) })) : [];
  const monthParts = spent > 0 ? [{ part: 'Días 1–10', share: r3(parts[0] / spent) }, { part: 'Días 11–20', share: r3(parts[1] / spent) }, { part: 'Días 21–fin', share: r3(parts[2] / spent) }] : [];

  // Concentración: tres primeras categorías de los últimos tres meses completos.
  const last3 = sums.slice(-3);
  const totals = new Map<string, { label: string; eur: number }>();
  for (const row of last3) for (const bucket of row.byCategory) if (bucket.eur > 0) totals.set(bucket.key, { label: bucket.label, eur: (totals.get(bucket.key)?.eur || 0) + bucket.eur });
  const spend3 = last3.reduce((s, row) => s + Math.max(0, row.spending), 0);
  const top3 = [...totals.values()].sort((a, b) => b.eur - a.eur).slice(0, 3);
  const concentration = spend3 > 0 && top3.length ? { top3Share: r3(top3.reduce((s, row) => s + row.eur, 0) / spend3), categories: top3.map((row) => untrusted(row.label, 40)) } : null;

  // Estacionalidad: solo con dos años de meses completos.
  let seasonality: { month: string; category: string; vsAverage: number }[] | null = null;
  if (months.length >= 24) {
    seasonality = [];
    const byMonthOfYear = new Map<string, number[]>();
    for (const row of sums) {
      const moy = row.month.slice(5, 7);
      byMonthOfYear.set(moy, [...(byMonthOfYear.get(moy) || []), row.spending]);
    }
    const overall = avg(sums.map((row) => row.spending));
    for (const [moy, values] of byMonthOfYear) {
      if (values.length < 2 || overall <= 0) continue;
      const ratio = avg(values) / overall - 1;
      if (Math.abs(ratio) >= 0.2 && values.every((value) => Math.sign(value / overall - 1) === Math.sign(ratio))) seasonality.push({ month: moy, category: 'Gasto total', vsAverage: r3(ratio) });
    }
  }

  // Gastos extraordinarios: muy por encima de lo habitual en su categoría y que no son recurrentes.
  const recurringKeys = new Set(input.recurring.filter((row) => row.direction === 'out').map((row) => row.key.slice(4)));
  const byCat = new Map<string, number[]>();
  for (const move of inRange) {
    const list = byCat.get(move.category);
    if (list) list.push(move.eur);
    else byCat.set(move.category, [move.eur]);
  }
  // Con pocos gastos en la categoría, la referencia es la mediana de todos los gastos del periodo.
  const overall = median(inRange.map((move) => move.eur));
  // La mediana de cada categoría una sola vez (antes se recalculaba por movimiento).
  const baseOf = new Map([...byCat.entries()].map(([category, values]) => [category, values.length >= 4 ? median(values) : overall]));
  const extraordinary = inRange
    .filter((move) => move.eur >= Math.max(150, (baseOf.get(move.category) ?? overall) * 3) && !recurringKeys.has(merchantKey(move.description || '')))
    .sort((a, b) => b.eur - a.eur)
    .slice(0, 10)
    .map((move) => ({ date: move.date.slice(0, 10), category: untrusted(move.category || 'Sin categoría', 40), amount: r2(move.eur), description: untrusted(move.description || '', 60) }));

  // Tendencia: tres últimos meses completos frente a los tres anteriores.
  const prev3 = sums.slice(-6, -3);
  const trend = last3.length === 3 && prev3.length === 3
    ? (() => {
      const a = avg(last3.map((row) => row.spending));
      const b = avg(prev3.map((row) => row.spending));
      return { last3: r2(a), previous3: r2(b), change: b > 0 ? r3(a / b - 1) : null };
    })()
    : null;

  return {
    habitual: { key: 'habitual', title: 'Categorías habituales', value: habitual, evidence: evidence(months.length, 'Gasto ordinario neto de devoluciones por mes completo') },
    merchants: { key: 'merchants', title: 'Comercios frecuentes', value: merchants, evidence: evidence(merchants.reduce((s, r) => s + r.count, 0), 'Conceptos normalizados de gastos (últimos 6 meses completos)', 6, ['Agrupa por el texto del concepto: un mismo comercio con textos muy distintos sale por separado']) },
    weekdays: { key: 'weekdays', title: 'Gasto por día de la semana', value: weekdays, evidence: evidence(inRange.length, 'Importe de gastos ordinarios por día de la semana') },
    monthParts: { key: 'month-parts', title: 'Gasto dentro del mes', value: monthParts, evidence: evidence(inRange.length, 'Importe de gastos ordinarios por tramo del mes') },
    concentration: { key: 'concentration', title: 'Concentración del gasto', value: concentration, evidence: evidence(last3.length, 'Tres categorías con más gasto en los tres últimos meses completos', 3) },
    seasonality: { key: 'seasonality', title: 'Estacionalidad', value: seasonality, evidence: evidence(months.length, 'Gasto por mes del año', 24, months.length < 24 ? ['Hacen falta 24 meses completos para hablar de estacionalidad'] : []) },
    extraordinary: { key: 'extraordinary', title: 'Gastos extraordinarios', value: extraordinary, evidence: evidence(inRange.length, 'Gastos al menos tres veces la mediana de su categoría (o de todos los gastos si la categoría tiene pocos) y 150 € o más, sin contar recurrentes') },
    trend: { key: 'spending-trend', title: 'Tendencia del gasto', value: trend, evidence: evidence(Math.min(6, sums.length), 'Media de gasto de los 3 últimos meses completos frente a los 3 anteriores', 6, trend ? [] : ['Hacen falta seis meses completos']) },
  };
}

export interface IncomePatterns {
  recurring: Pattern<{ name: string; cadence: string; amount: number; regular: boolean }[]>;
  variation: Pattern<{ average: number; cv: number | null; months: number } | null>;
  extraordinary: Pattern<{ date: string; amount: number; description: string }[]>;
  concentration: Pattern<{ topShare: number; source: string } | null>;
  regularity: Pattern<{ monthsWithIncome: number; months: number } | null>;
  trend: Pattern<{ last3: number; previous3: number; change: number | null } | null>;
}

export function incomePatterns(input: PatternInput): IncomePatterns {
  const count = Math.min(24, Math.max(3, input.months ?? 12));
  const months = completeMonths(input.moves, input.today, count);
  const sums = monthSummaries(input.moves, months, input.today, input.categories);
  const period = { from: months.length ? monthBounds(months[0]).from : input.today, to: months.length ? monthBounds(months[months.length - 1]).to : input.today };
  const unknown = sums.reduce((s, row) => s + row.unknown, 0);
  const evidence = (observations: number, dataUsed: string, needed = 6, extra: string[] = []): PatternEvidence => ({
    period, observations, coverage: { completeMonths: months.length, unknownMoves: unknown }, dataUsed, level: levelOf(months.length, needed),
    limitations: ['Solo ingresos ordinarios: los traspasos entre tus cuentas, ajustes, financiación y rendimientos de inversión no cuentan', ...(months.length < 3 ? ['Menos de tres meses completos'] : []), ...extra],
    updatedAt: input.today,
  });
  // Solo `cls === 'income'`: una transferencia propia nunca es ingreso; un importe alto no hace una nómina.
  const incomes = input.moves.filter((move) => move.cls === 'income' && move.eur != null && move.date.slice(0, 10) >= period.from && move.date.slice(0, 10) <= period.to) as (PfMove & { eur: number })[];
  const recurring = input.recurring
    .filter((row) => row.direction === 'in' && row.status !== 'dismissed')
    .map((row) => ({ name: row.name, cadence: row.cadence, amount: row.amount, regular: !row.variableAmount }));
  const monthly = sums.map((row) => row.income);
  const mean = avg(monthly);
  const sd = monthly.length >= 2 ? Math.sqrt(avg(monthly.map((value) => (value - mean) ** 2))) : null;
  const recurringKeys = new Set(input.recurring.filter((row) => row.direction === 'in').map((row) => row.key.slice(3)));
  const loose = incomes.filter((move) => !recurringKeys.has(merchantKey(move.description || '')));
  const looseMedian = median(loose.map((move) => move.eur));
  const extraordinary = loose
    .filter((move) => move.eur >= (loose.length >= 3 ? Math.max(300, looseMedian * 2) : 300))
    .sort((a, b) => b.eur - a.eur)
    .slice(0, 8)
    .map((move) => ({ date: move.date.slice(0, 10), amount: r2(move.eur), description: untrusted(move.description || '', 60) }));
  const bySource = new Map<string, number>();
  for (const move of incomes) {
    const key = merchantKey(move.description || '') || move.category || 'sin concepto';
    bySource.set(key, (bySource.get(key) || 0) + move.eur);
  }
  const totalIncome = [...bySource.values()].reduce((s, v) => s + v, 0);
  const topSource = [...bySource.entries()].sort((a, b) => b[1] - a[1])[0];
  const last3 = monthly.slice(-3);
  const prev3 = monthly.slice(-6, -3);
  return {
    recurring: { key: 'income-recurring', title: 'Ingresos recurrentes', value: recurring, evidence: evidence(recurring.length, 'Series de cobros con frecuencia reconocible (mismo concepto)', 6, ['Que un cobro se repita no lo convierte en nómina: Balance no lo etiqueta']) },
    variation: { key: 'income-variation', title: 'Variación de ingresos', value: months.length ? { average: r2(mean), cv: sd != null && mean > 0 ? r3(sd / mean) : null, months: months.length } : null, evidence: evidence(months.length, 'Ingresos ordinarios por mes completo') },
    extraordinary: { key: 'income-extraordinary', title: 'Ingresos extraordinarios', value: extraordinary, evidence: evidence(loose.length, 'Cobros que no forman parte de una serie, de 300 € o más (y el doble de la mediana si hay varios)') },
    concentration: { key: 'income-concentration', title: 'Concentración de fuentes', value: topSource && totalIncome > 0 ? { topShare: r3(topSource[1] / totalIncome), source: merchantLabel(topSource[0]) } : null, evidence: evidence(incomes.length, 'Ingresos por concepto normalizado') },
    regularity: { key: 'income-regularity', title: 'Regularidad', value: months.length ? { monthsWithIncome: monthly.filter((value) => value > 0).length, months: months.length } : null, evidence: evidence(months.length, 'Meses completos con algún ingreso ordinario') },
    trend: { key: 'income-trend', title: 'Tendencia de ingresos', value: last3.length === 3 && prev3.length === 3 ? { last3: r2(avg(last3)), previous3: r2(avg(prev3)), change: avg(prev3) > 0 ? r3(avg(last3) / avg(prev3) - 1) : null } : null, evidence: evidence(Math.min(6, monthly.length), 'Media de 3 meses frente a los 3 anteriores', 6) },
  };
}

export interface SavingsPatterns {
  monthly: Pattern<{ month: string; savings: number; rate: number | null }[]>;
  regularity: Pattern<{ positive: number; negative: string[]; months: number } | null>;
  trend: Pattern<{ last3: number; previous3: number; change: number | null } | null>;
  plannedVsRecorded: Pattern<{ planned: number; recorded: number | null; gap: number | null } | null>;
  goals: Pattern<{ name: string; contributedConfirmed: number; expectedMonthly: number }[]>;
}

export interface PlanningLike {
  capacity: { historicAverage: number | null; committedMonthly: number };
  goals: { name: string; status: string; monthlySavings: number; contributedConfirmed: number; shared?: boolean }[];
}

export function savingsPatterns(input: PatternInput & { planning: PlanningLike | null; includeShared?: boolean }): SavingsPatterns {
  const count = Math.min(24, Math.max(3, input.months ?? 12));
  const months = completeMonths(input.moves, input.today, count);
  const sums = monthSummaries(input.moves, months, input.today, input.categories);
  const period = { from: months.length ? monthBounds(months[0]).from : input.today, to: months.length ? monthBounds(months[months.length - 1]).to : input.today };
  const evidence = (observations: number, dataUsed: string, needed = 6): PatternEvidence => ({
    period, observations, coverage: { completeMonths: months.length, unknownMoves: sums.reduce((s, row) => s + row.unknown, 0) }, dataUsed, level: levelOf(months.length, needed),
    limitations: ['Ahorro = ingresos ordinarios − gasto neto de devoluciones (la misma definición de «Este mes»)', ...(months.length < 3 ? ['Menos de tres meses completos'] : [])],
    updatedAt: input.today,
  });
  const series = sums.map((row) => ({ month: row.month, savings: row.savings, rate: row.savingsRate == null ? null : r3(row.savingsRate) }));
  const values = series.map((row) => row.savings);
  const last3 = values.slice(-3);
  const prev3 = values.slice(-6, -3);
  const planning = input.planning;
  const goals = (planning?.goals || []).filter((goal) => goal.status === 'active' && (input.includeShared !== false || !goal.shared));
  return {
    monthly: { key: 'savings-monthly', title: 'Ahorro mensual', value: series, evidence: evidence(series.length, 'Resumen de cada mes completo') },
    regularity: { key: 'savings-regularity', title: 'Regularidad del ahorro', value: series.length ? { positive: values.filter((v) => v > 0).length, negative: series.filter((row) => row.savings < 0).map((row) => row.month), months: series.length } : null, evidence: evidence(series.length, 'Meses completos con ahorro positivo y negativo') },
    trend: { key: 'savings-trend', title: 'Evolución del ahorro', value: last3.length === 3 && prev3.length === 3 ? { last3: r2(avg(last3)), previous3: r2(avg(prev3)), change: avg(prev3) > 0 ? r3(avg(last3) / avg(prev3) - 1) : null } : null, evidence: evidence(Math.min(6, values.length), 'Media de 3 meses frente a los 3 anteriores') },
    plannedVsRecorded: { key: 'savings-planned', title: 'Previsto frente a registrado', value: planning ? { planned: r2(planning.capacity.committedMonthly), recorded: planning.capacity.historicAverage, gap: planning.capacity.historicAverage == null ? null : r2(planning.capacity.historicAverage - planning.capacity.committedMonthly) } : null, evidence: evidence(months.length, 'Aportación mensual comprometida en objetivos frente al ahorro medio registrado (capacidad de Objetivos)') },
    goals: { key: 'savings-goals', title: 'Aportaciones a objetivos', value: goals.map((goal) => ({ name: untrusted(goal.name, 40), contributedConfirmed: r2(goal.contributedConfirmed), expectedMonthly: r2(goal.monthlySavings) })), evidence: evidence(goals.length, 'Aportaciones confirmadas de los objetivos activos') },
  };
}
