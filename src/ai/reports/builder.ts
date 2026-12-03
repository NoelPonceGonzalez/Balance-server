/**
 * MACROFASE 05 (F) — Constructor de informes. Puro: recibe los datos ya cargados y devuelve el informe. No hay IA y
 * no hay fórmulas nuevas: el resumen sale de `summarize` (la misma función que la pantalla del mes), los presupuestos
 * de `budgetStatus`, el patrimonio de la serie de Patrimonio (`wealthSeries`) y las inversiones del contrato de
 * Inversiones. Lo que no se sabe queda vacío y se dice; nada se rellena para completar un apartado.
 */
import { budgetStatus, monthBounds, rootCategory, shiftMonth, summarize, type BudgetInput, type CategoryNode, type PfMove, type Summary } from '../../domain/personal-finance.js';
import { CADENCE_LABEL, type RecurringSeries } from '../auto/recurring.js';
import { merchantKey } from '../auto/merchant.js';
import { untrusted } from '../redact.js';
import { addDays, daysBetween, dayLabel, monthLabel, mondayOf, type ReportPeriod } from './period.js';
import { REPORT_SCHEMA, REPORT_VERSION, type ReportBasis, type ReportChart, type ReportContent, type ReportFact, type ReportSection, type ReportUnit } from './types.js';

export interface GoalRow {
  name: string;
  targetAmount: number;
  targetDate: string;
  accumulated: number | null;
  pct: number | null;
  state: string;
}

export interface UpcomingRow {
  date: string;
  name: string;
  amount: number;
  direction: 'in' | 'out';
  status: string;
  source: string;
}

export interface CurrentState {
  asOf: string;
  netEur: number | null;
  assetsEur: number | null;
  liabilitiesEur: number | null;
  availableEur: number | null;
  missing: string[];
  goals: GoalRow[];
  shared: { groups: number; net: number; pendingOut: number; pendingIn: number } | null;
  upcoming: UpcomingRow[];
  tax: { year: number; dividends: number; withheld: number; dividendRows: number; withheldRows: number } | null;
}

export interface WeightRow {
  label: string;
  eur: number;
  share: number | null;
}

export interface InvestmentsState {
  totals: {
    valueEur: number; valueComplete: boolean; openCostEur: number; openCostComplete: boolean; unrealizedEur: number | null; unrealizedPct: number | null;
    realizedEur: number | null; dividendsEur: number; interestEur: number; rewardsEur: number; withholdingEur: number; standaloneFeesEur: number; totalEur: number | null;
  };
  basis: { cost: string; result: string };
  byClass: WeightRow[];
  byCurrency: WeightRow[];
  concentration: { top1: number | null; top5: number | null; count: number };
  positions: { name: string; assetClass: string; valueEur: number | null; unrealizedEur: number | null; unrealizedPct: number | null; totalEur: number | null; quantity: number }[];
  missing: string[];
}

export interface PerformanceState {
  twr: { status: 'exact' | 'estimate' | 'insufficient'; cumulative: number | null; annual: number | null; from: string | null; to: string | null };
  volatility: number | null;
  maxDrawdown: number | null;
  counts: { exact: number; estimate: number; gaps: number; days: number };
}

export interface ReportInput {
  today: string;
  timezone: string;
  generatedAt: string;
  /** Movimientos que cubren el periodo, su anterior comparable y los 12 meses previos al final del periodo. */
  moves: PfMove[];
  categories: CategoryNode[];
  budgets: BudgetInput[];
  /** Series recurrentes detectadas (las de la Automatización, con las exclusiones del usuario). */
  recurring: RecurringSeries[];
  /** Suscripciones al mes y al año: la misma cifra que la pantalla de Automatización. */
  subscriptions: { monthly: number; annual: number } | null;
  /** Serie de Patrimonio (fotos diarias + bienes y deudas). */
  netWorth: { day: string; netEur: number | null; complete: boolean }[];
  current: CurrentState | null;
  investments: InvestmentsState | null;
  performance: PerformanceState | null;
}

const r2 = (value: number) => Math.round(value * 100) / 100;
const pct = (share: number | null | undefined) => (share == null || !Number.isFinite(share) ? null : Math.round(share * 1000) / 10);
const delta = (now: number | null, before: number | null | undefined) => (now == null || before == null ? null : r2(now - before));
const sum = (values: number[]) => r2(values.reduce((total, value) => total + value, 0));
const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const day = (move: PfMove) => move.date.slice(0, 10);
const within = (move: PfMove, from: string, to: string) => day(move) >= from && day(move) <= to;
const text = (value: unknown, max = 60) => untrusted(value, max) || '—';

function fact(id: string, label: string, value: number | string | null, unit: ReportUnit, basis: ReportBasis, extra: Partial<ReportFact> = {}): ReportFact {
  return { id, label, value, unit, basis, ...extra };
}

function compared(id: string, label: string, now: number | null, before: number | null | undefined, unit: ReportUnit, basis: ReportBasis = 'confirmed'): ReportFact {
  return before === undefined ? fact(id, label, now, unit, basis) : fact(id, label, now, unit, basis, { previous: before, delta: delta(now, before) });
}

function rangeSummary(input: ReportInput, from: string, to: string, label: string): Summary {
  return summarize(input.moves, { month: label, from, to, days: daysBetween(from, to) }, input.today, input.categories);
}

const STATUS_LABEL: Record<string, string> = { fixed: 'Fijo', confirmed: 'Confirmada', possible: 'Posible', unconfirmed: 'Sin confirmar', dismissed: 'Descartada' };
const GOAL_STATE: Record<string, string> = {
  'no-data': 'Sin saldo real', reached: 'Conseguido', overdue: 'Fecha pasada', 'on-track': 'Al ritmo', behind: 'Por detrás', 'no-contribution': 'Sin aportación', paused: 'En pausa',
};

/* ───────────── Secciones comunes ───────────── */

function summarySection(current: Summary, previous: Summary | null, period: ReportPeriod): ReportSection {
  const p = previous;
  const facts = [
    compared('summary.income', 'Ingresos', current.income, p ? p.income : undefined, 'EUR'),
    compared('summary.spending', 'Gasto (neto de devoluciones)', current.spending, p ? p.spending : undefined, 'EUR'),
    compared('summary.savings', 'Ahorro (ingresos − gasto)', current.savings, p ? p.savings : undefined, 'EUR'),
    compared('summary.savingsRate', 'Tasa de ahorro', pct(current.savingsRate), p ? pct(p.savingsRate) : undefined, '%'),
    fact('summary.refunds', 'Devoluciones', current.refunds, 'EUR', 'confirmed'),
    fact('summary.invested', 'Dinero puesto en inversiones (neto)', current.invested, 'EUR', 'confirmed'),
    fact('summary.investmentIncome', 'Rendimientos de inversión cobrados', current.investmentIncome, 'EUR', 'confirmed'),
  ];
  const notes = [
    'Por la fecha contable de cada movimiento. Los traspasos entre tus cuentas, la financiación y los ajustes no son ni ingreso ni gasto.',
    ...(current.internal.count ? [`${current.internal.count} traspasos entre cuentas propias no cuentan como ingreso ni gasto.`] : []),
    ...(current.adjustments.count ? [`${current.adjustments.count} ajustes de saldo quedan fuera.`] : []),
    ...(current.unknown ? [`${current.unknown} movimientos sin cambio a euros quedan fuera: las cifras pueden estar incompletas.`] : []),
    ...(period.partial ? [`Periodo en curso: ${period.elapsedDays} de ${period.days} días. Se compara con los mismos días del periodo anterior.`] : []),
  ];
  const hasData = current.income !== 0 || current.expenses !== 0 || current.refunds !== 0 || current.invested !== 0;
  return { id: 'summary', title: 'Resumen', status: hasData ? 'ok' : 'empty', basis: 'confirmed', facts, notes: hasData ? notes : ['No hay movimientos registrados en este periodo.', ...notes.slice(1)] };
}

function categoriesSection(current: Summary, previous: Summary | null): ReportSection {
  const before = new Map((previous?.byCategory || []).map((row) => [row.key, row.eur]));
  const rows = current.byCategory
    .filter((row) => row.eur !== 0)
    .map((row) => ({ category: text(row.label, 40), eur: row.eur, share: pct(row.share), previous: previous ? r2(before.get(row.key) ?? 0) : null, delta: previous ? r2(row.eur - (before.get(row.key) ?? 0)) : null, count: row.count }));
  const top = rows.slice(0, 7);
  const rest = rows.slice(7);
  const chart: ReportChart = {
    id: 'categories', type: 'share', title: 'Gasto por categoría', unit: 'EUR', series: [{ key: 'eur', label: 'Gasto' }],
    points: [...top.map((row) => ({ label: row.category, values: { eur: row.eur } })), ...(rest.length ? [{ label: 'Otras', values: { eur: sum(rest.map((row) => row.eur)) } }] : [])],
  };
  return {
    id: 'categories', title: 'Gasto por categoría', status: rows.length ? 'ok' : 'empty', basis: 'confirmed',
    facts: rows.length ? [fact('categories.top', 'Categoría con más gasto', rows[0].category, 'text', 'confirmed'), fact('categories.topEur', 'Gasto en esa categoría', rows[0].eur, 'EUR', 'confirmed'), fact('categories.count', 'Categorías con gasto', rows.length, 'count', 'confirmed')] : [],
    table: { columns: [{ key: 'category', label: 'Categoría', unit: 'text' }, { key: 'eur', label: 'Gasto', unit: 'EUR' }, { key: 'share', label: '% del gasto', unit: '%' }, ...(previous ? [{ key: 'previous', label: 'Periodo anterior', unit: 'EUR' as const }, { key: 'delta', label: 'Diferencia', unit: 'EUR' as const }] : []), { key: 'count', label: 'Movimientos', unit: 'count' }], rows },
    chart: rows.length ? chart : undefined,
    notes: ['Agrupado por categoría principal (las subcategorías suman en su categoría). Las devoluciones restan del gasto de su categoría.', ...(current.groupedCount ? [`${current.groupedCount} gastos se reparten en varios meses (periodificados) y cuentan por su fecha contable.`] : [])],
  };
}

function incomeSection(current: Summary): ReportSection {
  const rows = current.incomeByCategory.filter((row) => row.eur !== 0).map((row) => ({ source: text(row.label, 40), eur: row.eur, share: pct(row.share), count: row.count }));
  return {
    id: 'income', title: 'Ingresos por origen', status: rows.length ? 'ok' : 'empty', basis: 'confirmed',
    facts: rows.length ? [fact('income.top', 'Principal origen de ingresos', rows[0].source, 'text', 'confirmed'), fact('income.topShare', 'Parte de los ingresos', rows[0].share, '%', 'confirmed')] : [],
    table: { columns: [{ key: 'source', label: 'Categoría', unit: 'text' }, { key: 'eur', label: 'Importe', unit: 'EUR' }, { key: 'share', label: '% de los ingresos', unit: '%' }, { key: 'count', label: 'Movimientos', unit: 'count' }], rows },
    notes: ['Solo ingresos ordinarios. Los rendimientos de inversión (dividendos, intereses) van en su apartado.'],
  };
}

function evolutionSection(input: ReportInput, period: ReportPeriod): ReportSection {
  const buckets: { label: string; from: string; to: string }[] = [];
  if (period.kind === 'weekly') {
    for (let i = 0; i < 7; i += 1) {
      const d = addDays(period.from, i);
      if (d > input.today) break;
      buckets.push({ label: dayLabel(d, false), from: d, to: d });
    }
  } else if (period.kind === 'monthly') {
    const month = period.from.slice(0, 7);
    for (let i = 11; i >= 0; i -= 1) {
      const m = shiftMonth(month, -i);
      const bounds = monthBounds(m);
      buckets.push({ label: monthLabel(m), from: bounds.from, to: bounds.to });
    }
  } else if (period.days > 62) {
    let m = period.from.slice(0, 7);
    while (m <= period.to.slice(0, 7) && monthBounds(m).from <= input.today) {
      const bounds = monthBounds(m);
      buckets.push({ label: monthLabel(m), from: bounds.from < period.from ? period.from : bounds.from, to: bounds.to > period.to ? period.to : bounds.to });
      m = shiftMonth(m, 1);
    }
  } else {
    let start = period.from;
    while (start <= period.to && start <= input.today) {
      const end = addDays(mondayOf(start), 6);
      const to = end > period.to ? period.to : end;
      buckets.push({ label: `Semana del ${dayLabel(start, false)}`, from: start, to });
      start = addDays(to, 1);
    }
  }
  const rows = buckets.map((bucket) => {
    const s = rangeSummary(input, bucket.from, bucket.to, bucket.label);
    return { period: bucket.label, from: bucket.from, to: bucket.to, income: s.income, spending: s.spending, savings: s.savings, complete: s.complete && s.unknown === 0 ? 'Sí' : 'No' };
  });
  const any = rows.some((row) => row.income !== 0 || row.spending !== 0);
  return {
    id: 'evolution', title: period.kind === 'weekly' ? 'Día a día' : 'Evolución', status: any ? 'ok' : 'empty', basis: 'confirmed', facts: [],
    table: { columns: [{ key: 'period', label: 'Periodo', unit: 'text' }, { key: 'income', label: 'Ingresos', unit: 'EUR' }, { key: 'spending', label: 'Gasto', unit: 'EUR' }, { key: 'savings', label: 'Ahorro', unit: 'EUR' }, { key: 'complete', label: 'Cerrado y completo', unit: 'text' }], rows: rows.map(({ from: _f, to: _t, ...rest }) => rest) },
    chart: any ? { id: 'evolution', type: 'bars', title: 'Ingresos y gasto', unit: 'EUR', series: [{ key: 'income', label: 'Ingresos' }, { key: 'spending', label: 'Gasto' }], points: rows.map((row) => ({ label: row.period, values: { income: row.income, spending: row.spending } })) } : undefined,
    notes: period.kind === 'monthly' ? ['Los doce meses que terminan en el del informe. Un mes en curso no está cerrado.'] : [],
  };
}

function budgetsSection(input: ReportInput, current: Summary, period: ReportPeriod): ReportSection | null {
  if (period.kind !== 'monthly') return null;
  const month = period.from.slice(0, 7);
  const rows = budgetStatus(input.budgets, { ...current, month }, input.categories);
  if (!rows.length) return { id: 'budgets', title: 'Presupuestos', status: 'empty', basis: 'confirmed', facts: [], notes: ['No había presupuestos activos en este mes.'] };
  const over = rows.filter((row) => row.over);
  return {
    id: 'budgets', title: 'Presupuestos', status: 'ok', basis: 'confirmed',
    facts: [fact('budgets.count', 'Presupuestos activos', rows.length, 'count', 'confirmed'), fact('budgets.over', 'Superados', over.length, 'count', 'confirmed'), fact('budgets.overBy', 'Exceso total', sum(over.map((row) => row.overBy)), 'EUR', 'confirmed')],
    table: {
      columns: [{ key: 'category', label: 'Categoría', unit: 'text' }, { key: 'amount', label: 'Presupuesto', unit: 'EUR' }, { key: 'spent', label: 'Gastado', unit: 'EUR' }, { key: 'remaining', label: 'Queda', unit: 'EUR' }, { key: 'used', label: '% usado', unit: '%' }],
      rows: rows.map((row) => ({ category: text(row.category, 40), amount: row.amount, spent: row.spent, remaining: row.remaining, used: pct(row.used) })),
    },
    notes: ['El presupuesto de una categoría incluye sus subcategorías y solo cuenta gasto ordinario neto de devoluciones.', ...(period.partial ? ['Mes en curso: lo gastado es hasta hoy.'] : [])],
  };
}

function recurringSection(input: ReportInput, period: ReportPeriod): ReportSection {
  const series = input.recurring.filter((row) => row.direction === 'out' && row.status !== 'dismissed');
  const rows = series
    .map((row) => {
      const key = row.key.slice(row.key.indexOf(':') + 1);
      const charged = input.moves.filter((move) => move.cls === 'expense' && move.eur != null && within(move, period.from, period.to) && merchantKey(move.description || '') === key);
      return { name: text(row.name, 50), cadence: CADENCE_LABEL[row.cadence], amount: row.amount, monthly: row.monthly, annual: row.annual, charges: charged.length, charged: sum(charged.map((move) => move.eur as number)), status: STATUS_LABEL[row.status] || row.status };
    })
    .sort((a, b) => b.monthly - a.monthly);
  const chargedTotal = sum(rows.map((row) => row.charged));
  const facts = [
    fact('recurring.count', 'Pagos recurrentes detectados', rows.length, 'count', 'estimate'),
    fact('recurring.charged', 'Cobrado en el periodo por esos pagos', chargedTotal, 'EUR', 'confirmed'),
    ...(input.subscriptions ? [fact('recurring.subscriptionsMonthly', 'Suscripciones al mes (estimación)', input.subscriptions.monthly, 'EUR', 'estimate'), fact('recurring.subscriptionsAnnual', 'Suscripciones al año (estimación)', input.subscriptions.annual, 'EUR', 'estimate')] : []),
  ];
  return {
    id: 'recurring', title: 'Pagos recurrentes y suscripciones', status: rows.length ? 'ok' : 'empty', basis: 'estimate', facts,
    table: { columns: [{ key: 'name', label: 'Pago', unit: 'text' }, { key: 'cadence', label: 'Frecuencia', unit: 'text' }, { key: 'amount', label: 'Importe habitual', unit: 'EUR' }, { key: 'monthly', label: 'Al mes', unit: 'EUR' }, { key: 'annual', label: 'Al año', unit: 'EUR' }, { key: 'charges', label: 'Cobros en el periodo', unit: 'count' }, { key: 'charged', label: 'Cobrado en el periodo', unit: 'EUR' }, { key: 'status', label: 'Estado', unit: 'text' }], rows },
    notes: [
      'Detectados por repetición de comercio, importe y frecuencia (los mismos de Automatización). Las cifras al mes y al año son estimaciones, no compromisos.',
      'Que no aparezca un cobro reciente no significa que el servicio se haya dado de baja.',
    ],
  };
}

function extraordinarySection(input: ReportInput, period: ReportPeriod): ReportSection {
  const baseFrom = addDays(period.to > input.today ? input.today : period.to, -365);
  const history = input.moves.filter((move) => move.cls === 'expense' && move.eur != null && day(move) >= baseFrom && day(move) <= period.to) as (PfMove & { eur: number })[];
  const byCat = new Map<string, number[]>();
  for (const move of history) {
    const list = byCat.get(move.category);
    if (list) list.push(move.eur);
    else byCat.set(move.category, [move.eur]);
  }
  const overall = median(history.map((move) => move.eur));
  // La mediana de cada categoría una sola vez (antes se recalculaba por movimiento: lento con mucho historial).
  const baseOf = new Map([...byCat.entries()].map(([category, values]) => [category, values.length >= 4 ? median(values) : overall]));
  const outKeys = new Set(input.recurring.filter((row) => row.direction === 'out').map((row) => row.key.slice(4)));
  const inKeys = new Set(input.recurring.filter((row) => row.direction === 'in').map((row) => row.key.slice(3)));
  const expenses = history
    .filter((move) => within(move, period.from, period.to))
    .filter((move) => move.eur >= Math.max(150, (baseOf.get(move.category) ?? overall) * 3) && !outKeys.has(merchantKey(move.description || '')))
    .sort((a, b) => b.eur - a.eur)
    .slice(0, 8);
  const incomes = input.moves
    .filter((move) => move.cls === 'income' && move.eur != null && within(move, period.from, period.to) && !inKeys.has(merchantKey(move.description || '')) && (move.eur as number) >= 300)
    .sort((a, b) => (b.eur as number) - (a.eur as number))
    .slice(0, 8);
  const rows = [
    ...expenses.map((move) => ({ date: day(move), type: 'Gasto', description: text(move.description, 60), category: text(rootCategory(move.category || '', input.categories), 40), eur: r2(move.eur) })),
    ...incomes.map((move) => ({ date: day(move), type: 'Ingreso', description: text(move.description, 60), category: text(rootCategory(move.category || '', input.categories), 40), eur: r2(move.eur as number) })),
  ];
  return {
    id: 'extraordinary', title: 'Movimientos extraordinarios', status: rows.length ? 'ok' : 'empty', basis: 'confirmed',
    facts: [fact('extraordinary.expenses', 'Gastos extraordinarios', sum(expenses.map((move) => move.eur)), 'EUR', 'confirmed'), fact('extraordinary.incomes', 'Ingresos extraordinarios', sum(incomes.map((move) => move.eur as number)), 'EUR', 'confirmed')],
    table: { columns: [{ key: 'date', label: 'Fecha', unit: 'date' }, { key: 'type', label: 'Tipo', unit: 'text' }, { key: 'description', label: 'Concepto', unit: 'text' }, { key: 'category', label: 'Categoría', unit: 'text' }, { key: 'eur', label: 'Importe', unit: 'EUR' }], rows },
    notes: ['Gasto extraordinario: al menos tres veces lo habitual en su categoría en el último año (o de todos los gastos si la categoría tiene pocos) y 150 € o más, sin contar pagos recurrentes. Ingreso extraordinario: cobro de 300 € o más que no forma parte de una serie. Extraordinario no quiere decir incorrecto.'],
  };
}

function wealthSection(input: ReportInput, period: ReportPeriod): ReportSection {
  const points = [...input.netWorth].sort((a, b) => (a.day < b.day ? -1 : 1));
  const before = points.filter((point) => point.day < period.from);
  const inside = points.filter((point) => point.day >= period.from && point.day <= period.to);
  const start = before.length ? before[before.length - 1] : inside[0];
  const end = inside.length ? inside[inside.length - 1] : null;
  if (!start || !end || start === end) {
    return { id: 'wealth', title: 'Patrimonio neto', status: 'insufficient', basis: 'confirmed', facts: [], notes: ['No hay fotos diarias suficientes del patrimonio en este periodo.'] };
  }
  const startEur = start.netEur;
  const endEur = end.netEur;
  const step = Math.max(1, Math.ceil(inside.length / 60));
  const sampled = inside.filter((_, index) => index % step === 0 || index === inside.length - 1);
  const notes = [
    `Desde la foto del ${dayLabel(start.day)} hasta la del ${dayLabel(end.day)}. Incluye bienes y deudas por su valoración de cada día.`,
    'La variación incluye cambios de valor de mercado y revalorizaciones: no es lo mismo que el ahorro.',
    ...(start.complete && end.complete ? [] : ['Alguna de las fotos está incompleta (falta un precio, un cambio o una valoración).']),
    ...(startEur == null || endEur == null ? ['Sin valor completo en alguno de los extremos: no se calcula la variación.'] : []),
  ];
  return {
    id: 'wealth', title: 'Patrimonio neto', status: 'ok', basis: 'confirmed',
    facts: [
      fact('wealth.start', 'Al empezar', startEur, 'EUR', 'confirmed', { note: dayLabel(start.day) }),
      fact('wealth.end', 'Al terminar', endEur, 'EUR', 'confirmed', { note: dayLabel(end.day) }),
      fact('wealth.change', 'Variación', delta(endEur, startEur), 'EUR', 'confirmed'),
      fact('wealth.changePct', 'Variación (%)', startEur != null && endEur != null && startEur > 0 ? pct((endEur - startEur) / startEur) : null, '%', 'confirmed'),
    ],
    chart: { id: 'wealth', type: 'line', title: 'Patrimonio neto', unit: 'EUR', series: [{ key: 'net', label: 'Patrimonio neto' }], points: sampled.map((point) => ({ label: point.day, values: { net: point.netEur } })) },
    notes,
  };
}

function investmentFlowsSection(input: ReportInput, period: ReportPeriod, current: Summary): ReportSection {
  const inRange = input.moves.filter((move) => move.eur != null && within(move, period.from, period.to));
  const byKind = (kind: string) => sum(inRange.filter((move) => move.kind === kind).map((move) => Math.abs(move.eur as number)));
  const dividends = byKind('dividend');
  const interest = byKind('interest');
  const fees = byKind('fee');
  const any = dividends || interest || fees || current.invested || current.investmentIncome;
  return {
    id: 'investment-flows', title: 'Inversiones en el periodo', status: any ? 'ok' : 'empty', basis: 'confirmed',
    facts: [
      fact('flows.invested', 'Dinero puesto en inversiones (neto)', current.invested, 'EUR', 'confirmed'),
      fact('flows.dividends', 'Dividendos cobrados', dividends, 'EUR', 'confirmed'),
      fact('flows.interest', 'Intereses cobrados', interest, 'EUR', 'confirmed'),
      fact('flows.fees', 'Comisiones apuntadas', fees, 'EUR', 'confirmed'),
    ],
    notes: ['Movimientos del periodo según su significado (dividendo, interés, comisión). Importes brutos; la rentabilidad económica no es el beneficio fiscal.'],
  };
}

function situationSection(input: ReportInput): ReportSection | null {
  const now = input.current;
  if (!now) return null;
  return {
    id: 'situation', title: `Situación a fecha de generación (${dayLabel(now.asOf)})`, status: 'ok', basis: 'current',
    facts: [
      fact('now.net', 'Patrimonio neto', now.netEur, 'EUR', 'current'),
      fact('now.assets', 'Activos', now.assetsEur, 'EUR', 'current'),
      fact('now.liabilities', 'Deudas', now.liabilitiesEur, 'EUR', 'current'),
      fact('now.available', 'Disponible', now.availableEur, 'EUR', 'current'),
      ...(now.shared && now.shared.groups ? [fact('now.sharedNet', 'Saldo propio en gastos compartidos', now.shared.net, 'EUR', 'current')] : []),
    ],
    notes: ['Estado de hoy, no del periodo del informe.', ...now.missing.slice(0, 5)],
  };
}

function goalsSection(input: ReportInput): ReportSection | null {
  const goals = input.current?.goals;
  if (!goals) return null;
  if (!goals.length) return { id: 'goals', title: 'Objetivos', status: 'empty', basis: 'current', facts: [], notes: ['No hay objetivos de ahorro.'] };
  return {
    id: 'goals', title: 'Objetivos', status: 'ok', basis: 'current',
    facts: [fact('goals.count', 'Objetivos', goals.length, 'count', 'current'), fact('goals.reached', 'Conseguidos', goals.filter((goal) => goal.state === 'reached').length, 'count', 'current'), fact('goals.behind', 'Por detrás de su ritmo', goals.filter((goal) => goal.state === 'behind').length, 'count', 'current')],
    table: {
      columns: [{ key: 'name', label: 'Objetivo', unit: 'text' }, { key: 'target', label: 'Meta', unit: 'EUR' }, { key: 'date', label: 'Fecha', unit: 'date' }, { key: 'accumulated', label: 'Acumulado', unit: 'EUR' }, { key: 'pct', label: '% conseguido', unit: '%' }, { key: 'state', label: 'Estado', unit: 'text' }],
      rows: goals.map((goal) => ({ name: text(goal.name, 50), target: goal.targetAmount, date: goal.targetDate, accumulated: goal.accumulated, pct: pct(goal.pct), state: GOAL_STATE[goal.state] || goal.state })),
    },
    notes: ['Progreso de hoy (cuentas vinculadas o saldo escrito), no del periodo del informe.'],
  };
}

function upcomingSection(input: ReportInput, period: ReportPeriod): ReportSection | null {
  const now = input.current;
  if (!now || (period.kind !== 'weekly' && period.kind !== 'monthly')) return null;
  if (period.to < addDays(input.today, -40)) return null;
  const horizon = period.kind === 'weekly' ? 7 : 30;
  const until = addDays(input.today, horizon);
  const rows = now.upcoming
    .filter((row) => (row.status === 'expected' || row.status === 'pending') && row.source !== 'goal-target' && row.date >= input.today && row.date <= until)
    .map((row) => ({ date: row.date, name: text(row.name, 50), direction: row.direction === 'in' ? 'Entrada' : 'Salida', amount: row.amount, status: row.status === 'pending' ? 'Pendiente' : 'Previsto' }));
  const out = sum(rows.filter((row) => row.direction === 'Salida').map((row) => row.amount));
  const into = sum(rows.filter((row) => row.direction === 'Entrada').map((row) => row.amount));
  return {
    id: 'upcoming', title: `Próximos ${horizon} días (desde hoy)`, status: rows.length ? 'ok' : 'empty', basis: 'forecast',
    facts: [fact('upcoming.out', 'Salidas previstas', out, 'EUR', 'forecast'), fact('upcoming.in', 'Entradas previstas', into, 'EUR', 'forecast'), fact('upcoming.count', 'Compromisos', rows.length, 'count', 'forecast')],
    table: { columns: [{ key: 'date', label: 'Fecha', unit: 'date' }, { key: 'name', label: 'Concepto', unit: 'text' }, { key: 'direction', label: 'Sentido', unit: 'text' }, { key: 'amount', label: 'Importe', unit: 'EUR' }, { key: 'status', label: 'Estado', unit: 'text' }], rows },
    notes: ['Previsto según tus fijos, planes y objetivos (el mismo calendario). Lo previsto no está registrado.'],
  };
}

function taxSection(input: ReportInput, period: ReportPeriod): ReportSection | null {
  if (period.kind !== 'annual') return null;
  const year = Number(period.from.slice(0, 4));
  const tax = input.current?.tax;
  const notes = [
    'Resumen informativo. No es una declaración fiscal ni sustituye al informe de Impuestos ni a un asesor.',
    'Las ganancias y pérdidas por ventas (FIFO) se calculan en la sección de Impuestos, en tu dispositivo.',
  ];
  if (!tax || tax.year !== year) return { id: 'tax', title: 'Información fiscal conocida', status: 'empty', basis: 'confirmed', facts: [], notes: ['Para este año, consulta la sección de Impuestos.', ...notes] };
  return {
    id: 'tax', title: 'Información fiscal conocida', status: 'ok', basis: 'confirmed',
    facts: [fact('tax.dividends', 'Dividendos brutos registrados', tax.dividends, 'EUR', 'confirmed'), fact('tax.withheld', 'Retenciones registradas', tax.withheld, 'EUR', 'confirmed')],
    notes: [...(tax.dividendRows > tax.withheldRows ? ['Algunos dividendos no tienen la retención apuntada.'] : []), ...notes],
  };
}

function qualitySection(input: ReportInput, period: ReportPeriod, current: Summary): ReportSection {
  const inRange = input.moves.filter((move) => within(move, period.from, period.to));
  const uncategorized = inRange.filter((move) => move.cls === 'expense' && !move.category).length;
  const review = inRange.filter((move) => move.review).length;
  const missing = [
    ...(current.unknown ? [`${current.unknown} movimientos sin cambio a euros`] : []),
    ...(uncategorized ? [`${uncategorized} gastos sin categoría`] : []),
    ...(review ? [`${review} movimientos con el significado por confirmar`] : []),
  ];
  return {
    id: 'quality', title: 'Calidad de los datos', status: 'ok', basis: 'confirmed',
    facts: [fact('quality.moves', 'Movimientos del periodo', inRange.length, 'count', 'confirmed'), fact('quality.unknown', 'Sin cambio a euros', current.unknown, 'count', 'confirmed'), fact('quality.uncategorized', 'Gastos sin categoría', uncategorized, 'count', 'confirmed'), fact('quality.review', 'Por confirmar', review, 'count', 'confirmed')],
    notes: missing.length ? missing : ['Sin incidencias conocidas en los movimientos del periodo.'],
  };
}

/* ───────────── Informe de inversiones ───────────── */

function portfolioSections(input: ReportInput, period: ReportPeriod, current: Summary): ReportSection[] {
  const inv = input.investments;
  if (!inv || (!inv.positions.length && inv.totals.valueEur === 0)) {
    return [{ id: 'portfolio', title: 'Cartera', status: 'empty', basis: 'current', facts: [], notes: ['No hay inversiones con posiciones registradas.'] }];
  }
  const t = inv.totals;
  const portfolio: ReportSection = {
    id: 'portfolio', title: 'Cartera (a fecha de generación)', status: 'ok', basis: 'current',
    facts: [
      fact('portfolio.value', 'Valor actual', t.valueComplete ? t.valueEur : null, 'EUR', 'current', t.valueComplete ? {} : { note: `Valor parcial conocido: ${t.valueEur}` }),
      fact('portfolio.cost', 'Coste de lo que tienes', t.openCostComplete ? t.openCostEur : null, 'EUR', 'current'),
      fact('portfolio.unrealized', 'Ganancia o pérdida no realizada', t.unrealizedEur, 'EUR', 'estimate'),
      fact('portfolio.unrealizedPct', 'No realizada (%)', pct(t.unrealizedPct), '%', 'estimate'),
      fact('portfolio.realized', 'Resultado realizado (desde el inicio)', t.realizedEur, 'EUR', 'confirmed'),
      fact('portfolio.dividends', 'Dividendos (desde el inicio)', t.dividendsEur, 'EUR', 'confirmed'),
      fact('portfolio.interest', 'Intereses (desde el inicio)', t.interestEur, 'EUR', 'confirmed'),
      fact('portfolio.withholding', 'Retenciones (desde el inicio)', t.withholdingEur, 'EUR', 'confirmed'),
      fact('portfolio.fees', 'Comisiones apuntadas aparte', t.standaloneFeesEur, 'EUR', 'confirmed'),
      fact('portfolio.total', 'Resultado total', t.totalEur, 'EUR', 'estimate'),
    ],
    notes: [inv.basis.cost, inv.basis.result, 'No es una recomendación de inversión.', ...inv.missing.slice(0, 5)],
  };
  const allocation: ReportSection = {
    id: 'allocation', title: 'Distribución', status: inv.byClass.length ? 'ok' : 'empty', basis: 'current',
    facts: [fact('allocation.top1', 'Mayor posición (% de la cartera)', pct(inv.concentration.top1), '%', 'current'), fact('allocation.top5', 'Cinco mayores (% de la cartera)', pct(inv.concentration.top5), '%', 'current'), fact('allocation.positions', 'Posiciones abiertas', inv.concentration.count, 'count', 'current')],
    table: { columns: [{ key: 'label', label: 'Tipo de activo', unit: 'text' }, { key: 'eur', label: 'Valor', unit: 'EUR' }, { key: 'share', label: '% de la cartera', unit: '%' }], rows: inv.byClass.map((row) => ({ label: text(row.label, 40), eur: row.eur, share: pct(row.share) })) },
    chart: inv.byClass.length ? { id: 'allocation', type: 'share', title: 'Por tipo de activo', unit: 'EUR', series: [{ key: 'eur', label: 'Valor' }], points: inv.byClass.map((row) => ({ label: text(row.label, 40), values: { eur: row.eur } })) } : undefined,
    notes: [`Por moneda: ${inv.byCurrency.map((row) => `${text(row.label, 8)} ${pct(row.share) ?? '—'} %`).join(' · ') || '—'}.`, 'Sector, región y emisor: no se conocen.'],
  };
  const perf = input.performance;
  const performance: ReportSection = perf
    ? {
        id: 'performance', title: 'Rentabilidad del periodo', status: perf.twr.status === 'insufficient' ? 'insufficient' : 'ok', basis: perf.twr.status === 'exact' ? 'confirmed' : 'estimate',
        facts: [
          fact('performance.twr', 'Rentabilidad ponderada por tiempo', pct(perf.twr.cumulative), '%', perf.twr.status === 'exact' ? 'confirmed' : 'estimate'),
          fact('performance.twrAnnual', 'Anualizada', pct(perf.twr.annual), '%', 'estimate'),
          fact('performance.volatility', 'Volatilidad histórica (anual)', pct(perf.volatility), '%', 'estimate'),
          fact('performance.maxDrawdown', 'Mayor caída', perf.maxDrawdown == null ? null : -1 * (pct(perf.maxDrawdown) as number), '%', 'estimate'),
        ],
        notes: [
          perf.twr.from && perf.twr.to ? `Calculada del ${dayLabel(perf.twr.from)} al ${dayLabel(perf.twr.to)} con las fotos diarias (${perf.counts.exact} tramos exactos, ${perf.counts.estimate} estimados, ${perf.counts.gaps} huecos).` : 'No hay fotos diarias suficientes para calcularla.',
          'Rentabilidades pasadas no garantizan resultados futuros. La anualizada solo aparece con al menos un año de datos.',
        ],
      }
    : { id: 'performance', title: 'Rentabilidad del periodo', status: 'insufficient', basis: 'estimate', facts: [], notes: ['No se pudo calcular la rentabilidad del periodo.'] };
  const positions: ReportSection = {
    id: 'positions', title: 'Posiciones principales', status: inv.positions.length ? 'ok' : 'empty', basis: 'current', facts: [],
    table: {
      columns: [{ key: 'name', label: 'Posición', unit: 'text' }, { key: 'value', label: 'Valor', unit: 'EUR' }, { key: 'unrealized', label: 'No realizada', unit: 'EUR' }, { key: 'unrealizedPct', label: 'No realizada (%)', unit: '%' }, { key: 'total', label: 'Resultado total', unit: 'EUR' }],
      rows: [...inv.positions]
        .filter((row) => row.quantity > 0)
        .sort((a, b) => (b.valueEur ?? -1) - (a.valueEur ?? -1))
        .slice(0, 15)
        .map((row) => ({ name: text(row.name, 50), value: row.valueEur, unrealized: row.unrealizedEur, unrealizedPct: pct(row.unrealizedPct), total: row.totalEur })),
    },
    notes: inv.positions.filter((row) => row.quantity > 0).length > 15 ? ['Las 15 de más valor.'] : [],
  };
  return [portfolio, allocation, performance, positions, investmentFlowsSection(input, period, current)];
}

/* ───────────── Ensamblado ───────────── */

const TITLES: Record<ReportPeriod['kind'], string> = { weekly: 'Informe semanal', monthly: 'Informe mensual', annual: 'Informe anual', investments: 'Informe de inversiones', custom: 'Informe personalizado' };

export function buildReport(period: ReportPeriod, input: ReportInput): ReportContent {
  const current = rangeSummary(input, period.from, period.to, period.label);
  const previous = period.previous ? rangeSummary(input, period.previous.from, period.previous.to, period.previous.label) : null;
  let sections: (ReportSection | null)[];
  if (period.kind === 'investments') {
    sections = [...portfolioSections(input, period, current), wealthSection(input, period), qualitySection(input, period, current)];
  } else {
    sections = [
      summarySection(current, previous, period),
      period.kind === 'monthly' && period.lastYear ? lastYearSection(input, period, current) : null,
      categoriesSection(current, previous),
      incomeSection(current),
      evolutionSection(input, period),
      budgetsSection(input, current, period),
      recurringSection(input, period),
      extraordinarySection(input, period),
      wealthSection(input, period),
      period.kind === 'weekly' ? null : investmentFlowsSection(input, period, current),
      taxSection(input, period),
      upcomingSection(input, period),
      situationSection(input),
      period.kind === 'weekly' ? null : goalsSection(input),
      qualitySection(input, period, current),
    ];
  }
  const list = sections.filter((section): section is ReportSection => section != null);
  const uncategorized = input.moves.filter((move) => within(move, period.from, period.to) && move.cls === 'expense' && !move.category).length;
  const wealth = list.find((section) => section.id === 'wealth');
  const missing = [
    ...(current.unknown ? [`${current.unknown} movimientos sin cambio a euros`] : []),
    ...(uncategorized ? [`${uncategorized} gastos sin categoría`] : []),
    ...(wealth?.status === 'insufficient' ? ['Fotos del patrimonio insuficientes en el periodo'] : []),
    ...(input.current?.missing || []).slice(0, 5),
    ...(input.investments?.missing || []).slice(0, 5),
  ];
  return {
    schema: REPORT_SCHEMA,
    version: REPORT_VERSION,
    kind: period.kind,
    title: TITLES[period.kind],
    period: { from: period.from, to: period.to, label: period.label, days: period.days, partial: period.partial, elapsedDays: period.elapsedDays, timezone: input.timezone, previous: period.previous },
    generatedAt: input.generatedAt,
    asOf: input.today,
    currency: 'EUR',
    sections: list,
    statements: [],
    meta: {
      sources: [
        'Movimientos registrados (libro)', 'Categorías',
        ...(period.kind === 'monthly' ? ['Presupuestos'] : []),
        'Fotos diarias del patrimonio', 'Pagos recurrentes detectados',
        ...(input.current ? ['Patrimonio, objetivos y calendario a fecha de generación'] : []),
        ...(input.investments ? ['Contrato de Inversiones'] : []),
      ],
      coverage: { complete: missing.length === 0, missing, unknownMoves: current.unknown, uncategorized },
      limitations: [
        'Cifras en euros. Los movimientos en otra moneda sin cambio quedan fuera y se cuentan.',
        ...(period.partial ? ['Periodo en curso: faltan los días que aún no han pasado.'] : []),
        'Solo lo registrado en Balance: lo que no está apuntado no aparece.',
      ],
      basisNote: 'Registrado: está en el libro. Previsto: según fijos, planes y objetivos. Estimación: cálculo identificado como aproximado. A fecha de generación: estado de hoy.',
      disclaimer: period.kind === 'annual' ? 'Este informe no es una declaración fiscal oficial.' : period.kind === 'investments' ? 'Información, no recomendación de inversión.' : null,
    },
  };
}

function lastYearSection(input: ReportInput, period: ReportPeriod, current: Summary): ReportSection {
  const ly = period.lastYear as { from: string; to: string; label: string };
  const before = rangeSummary(input, ly.from, ly.to, ly.label);
  const empty = before.income === 0 && before.expenses === 0;
  return {
    id: 'last-year', title: `Frente a ${ly.label.toLowerCase()}`, status: empty ? 'insufficient' : 'ok', basis: 'confirmed',
    facts: empty ? [] : [compared('lastYear.income', 'Ingresos', current.income, before.income, 'EUR'), compared('lastYear.spending', 'Gasto', current.spending, before.spending, 'EUR'), compared('lastYear.savings', 'Ahorro', current.savings, before.savings, 'EUR')],
    notes: empty ? ['No hay movimientos registrados del mismo mes del año anterior.'] : [],
  };
}
