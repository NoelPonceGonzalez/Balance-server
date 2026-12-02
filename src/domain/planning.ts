/**
 * 5.D — Balance Financial Planning (cálculo puro). Sobre los planes de siempre, sin rehacerlos (D111):
 *  - Acumulado = dinero real (cuentas vinculadas o saldo real escrito); si no hay, no se inventa: se dice.
 *  - Aportado (confirmado) y previsto van siempre separados. Asignar dinero a un objetivo no crea patrimonio.
 *  - Proyecciones deterministas sin rentabilidad; una rentabilidad solo si el usuario la escribe, y es simulación.
 *  - Capacidad: histórico registrado (meses completos) frente a lo comprometido; nunca «tienes patrimonio, puedes».
 */
import { roundMoney } from './finance.js';
import { shareOf } from './contracts.js';
import { monthBounds, shiftMonth } from './personal-finance.js';

export const GOAL_TYPES = ['emergency', 'home', 'vehicle', 'travel', 'purchase', 'savings', 'custom'] as const;
export type GoalType = (typeof GOAL_TYPES)[number];
export const GOAL_STATUSES = ['active', 'paused', 'achieved', 'archived'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GOAL_LABEL: Record<GoalType, string> = {
  emergency: 'Fondo de emergencia', home: 'Vivienda', vehicle: 'Vehículo', travel: 'Viaje', purchase: 'Compra importante', savings: 'Ahorro', custom: 'Objetivo',
};

const MAX_MONTHS = 1200;

function monthIndex(day: string): number {
  const [y, m] = day.split('-').map(Number);
  return y * 12 + (m - 1);
}

function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Meses enteros desde hoy hasta la fecha (incluido el mes de la fecha si aún no ha pasado el día). */
export function monthsUntil(today: string, date: string): number {
  if (date <= today) return 0;
  let months = monthIndex(date) - monthIndex(today);
  if (Number(date.slice(8, 10)) < Number(today.slice(8, 10))) months -= 1;
  return Math.max(0, months);
}

function monthlyRate(annual: number | null | undefined): number {
  if (annual == null || !Number.isFinite(annual) || annual === 0) return 0;
  return Math.pow(1 + annual, 1 / 12) - 1;
}

/**
 * Fecha estimada para juntar `remaining` con `monthly` al mes (más `extra` hoy). Sin rentabilidad salvo que el usuario
 * la escriba. null si nunca se llega (aportación 0 o negativa y aún falta dinero).
 */
export function projectDate(remaining: number, monthly: number, today: string, extra = 0, annualReturn: number | null = null): { date: string | null; months: number | null } {
  let left = roundMoney(remaining - Math.max(0, extra));
  if (left <= 0) return { date: today, months: 0 };
  const rate = monthlyRate(annualReturn);
  if (!(monthly > 0) && !(rate > 0)) return { date: null, months: null };
  let saved = Math.max(0, extra);
  let target = remaining;
  for (let month = 1; month <= MAX_MONTHS; month += 1) {
    saved = saved * (1 + rate) + Math.max(0, monthly);
    if (saved + 1e-9 >= target) return { date: addMonths(today, month), months: month };
    left = target - saved;
    if (rate === 0 && monthly <= 0) break;
  }
  void left;
  return { date: null, months: null };
}

/** Aportación mensual necesaria para llegar en `targetDate`. null si la fecha ya pasó o es este mismo mes (imposible). */
export function requiredMonthly(remaining: number, today: string, targetDate: string, annualReturn: number | null = null, extra = 0): number | null {
  const left = roundMoney(remaining - Math.max(0, extra));
  if (left <= 0) return 0;
  const months = monthsUntil(today, targetDate);
  if (months <= 0) return null;
  const rate = monthlyRate(annualReturn);
  const grownExtra = Math.max(0, extra) * Math.pow(1 + rate, months) - Math.max(0, extra);
  const need = left - grownExtra;
  if (need <= 0) return 0;
  if (rate === 0) return roundMoney(need / months);
  return roundMoney((need * rate) / (Math.pow(1 + rate, months) - 1));
}

export interface GoalInput {
  id: string;
  name: string;
  goalType: GoalType;
  status: GoalStatus;
  priority: number | null;
  targetAmount: number;
  targetDate: string;
  /** Dinero real hoy (cuentas vinculadas o saldo escrito). null = no se sabe. */
  accumulated: number | null;
  accumulatedSource: 'accounts' | 'manual' | 'none';
  monthlySavings: number;
  /** Aportaciones confirmadas hasta hoy (ahorros marcados y extraordinarias confirmadas). */
  contributedConfirmed: number;
  extraordinaryConfirmed: number;
  /** Aportaciones previstas que quedan hasta la fecha objetivo (sin confirmar). */
  contributionsExpected: number;
  accountIds: string[];
}

export interface GoalProgress {
  id: string;
  accumulated: number | null;
  remaining: number | null;
  pct: number | null;
  reached: boolean;
  overdue: boolean;
  monthsLeft: number;
  requiredMonthly: number | null;
  /** El ritmo actual (aportación mensual del plan) basta para la fecha. null si no se puede saber. */
  onPace: boolean | null;
  projected: { date: string | null; months: number | null };
  state: 'no-data' | 'reached' | 'overdue' | 'on-track' | 'behind' | 'no-contribution' | 'paused';
}

export function goalProgress(goal: GoalInput, today: string): GoalProgress {
  const monthsLeft = monthsUntil(today, goal.targetDate);
  if (goal.accumulated == null) {
    return { id: goal.id, accumulated: null, remaining: null, pct: null, reached: false, overdue: goal.targetDate < today, monthsLeft, requiredMonthly: null, onPace: null, projected: { date: null, months: null }, state: 'no-data' };
  }
  const remaining = roundMoney(Math.max(0, goal.targetAmount - goal.accumulated));
  const reached = goal.targetAmount > 0 && goal.accumulated + 0.004 >= goal.targetAmount;
  const overdue = !reached && goal.targetDate < today;
  const required = reached ? 0 : overdue ? null : requiredMonthly(remaining, today, goal.targetDate);
  const projected = reached ? { date: today, months: 0 } : projectDate(remaining, goal.monthlySavings, today);
  const onPace = reached ? true : required == null ? false : goal.monthlySavings + 0.004 >= required;
  let state: GoalProgress['state'] = reached ? 'reached' : overdue ? 'overdue' : !(goal.monthlySavings > 0) ? 'no-contribution' : onPace ? 'on-track' : 'behind';
  if (goal.status === 'paused' && !reached) state = 'paused';
  return {
    id: goal.id,
    accumulated: goal.accumulated,
    remaining,
    pct: goal.targetAmount > 0 ? Math.min(1, Math.max(0, goal.accumulated / goal.targetAmount)) : null,
    reached,
    overdue,
    monthsLeft,
    requiredMonthly: required,
    onPace,
    projected,
    state,
  };
}

export interface Scenario {
  key: 'current' | 'more' | 'less' | 'extra' | 'date' | 'return';
  label: string;
  monthly: number;
  extra: number;
  targetDate: string;
  annualReturn: number | null;
  finishDate: string | null;
  finishMonths: number | null;
  requiredMonthly: number | null;
  /** Meses de diferencia frente al plan actual (negativo = antes). null si alguno no llega. */
  monthsVsCurrent: number | null;
  simulation: boolean;
}

export interface SimulationInput {
  remaining: number;
  today: string;
  monthly: number;
  targetDate: string;
  deltaMonthly?: number;
  extra?: number;
  newDate?: string | null;
  annualReturn?: number | null;
}

/** Escenarios deterministas. Ninguno escribe nada; la rentabilidad hipotética solo si se da, y se marca como simulación. */
export function scenarios(input: SimulationInput): Scenario[] {
  const delta = Math.abs(input.deltaMonthly ?? 100);
  const base = projectDate(input.remaining, input.monthly, input.today);
  const row = (key: Scenario['key'], label: string, monthly: number, extra: number, targetDate: string, annualReturn: number | null): Scenario => {
    const finish = projectDate(input.remaining, monthly, input.today, extra, annualReturn);
    return {
      key,
      label,
      monthly: roundMoney(monthly),
      extra,
      targetDate,
      annualReturn,
      finishDate: finish.date,
      finishMonths: finish.months,
      requiredMonthly: requiredMonthly(input.remaining, input.today, targetDate, annualReturn, extra),
      monthsVsCurrent: finish.months != null && base.months != null ? finish.months - base.months : null,
      simulation: annualReturn != null && annualReturn !== 0,
    };
  };
  const out = [
    row('current', 'Mantener la aportación', input.monthly, 0, input.targetDate, null),
    row('more', `Aportar ${delta} € más al mes`, input.monthly + delta, 0, input.targetDate, null),
    row('less', `Aportar ${delta} € menos al mes`, Math.max(0, input.monthly - delta), 0, input.targetDate, null),
  ];
  if (input.extra && input.extra > 0) out.push(row('extra', `Aportación extraordinaria de ${input.extra} €`, input.monthly, input.extra, input.targetDate, null));
  if (input.newDate) out.push(row('date', 'Cambiar la fecha objetivo', input.monthly, 0, input.newDate, null));
  if (input.annualReturn != null && input.annualReturn !== 0) out.push(row('return', `Simulación con un ${roundMoney(input.annualReturn * 100)} % anual (no garantizado)`, input.monthly, 0, input.targetDate, input.annualReturn));
  return out;
}

/* ───────────── Fondo de emergencia ───────────── */

export interface EmergencyInput {
  /** Gasto esencial por mes completo (solo categorías marcadas como esenciales). */
  months: { month: string; essential: number }[];
  targetMonths: number;
  manualTarget: number | null;
  current: number | null;
}

export interface EmergencyView {
  mode: 'manual' | 'months';
  essentialMonthly: number | null;
  monthsUsed: number;
  target: number | null;
  current: number | null;
  coverageMonths: number | null;
  gap: number | null;
  enoughData: boolean;
  note: string;
}

export const EMERGENCY_MIN_MONTHS = 3;

export function emergencyFund(input: EmergencyInput): EmergencyView {
  const used = input.months.filter((row) => Number.isFinite(row.essential));
  const enough = used.length >= EMERGENCY_MIN_MONTHS && used.some((row) => row.essential > 0);
  const essential = enough ? roundMoney(used.reduce((sum, row) => sum + row.essential, 0) / used.length) : null;
  const manual = input.manualTarget != null && input.manualTarget > 0;
  const target = manual ? roundMoney(input.manualTarget as number) : essential != null ? roundMoney(essential * input.targetMonths) : null;
  return {
    mode: manual ? 'manual' : 'months',
    essentialMonthly: essential,
    monthsUsed: used.length,
    target,
    current: input.current,
    coverageMonths: essential && essential > 0 && input.current != null ? Math.round((input.current / essential) * 10) / 10 : null,
    gap: target != null && input.current != null ? roundMoney(Math.max(0, target - input.current)) : null,
    enoughData: enough,
    note: manual
      ? 'Objetivo escrito a mano.'
      : enough
        ? `Media de ${used.length} meses completos de gastos en categorías marcadas como esenciales × ${input.targetMonths} meses. Es una referencia, no una recomendación.`
        : `Hacen falta al menos ${EMERGENCY_MIN_MONTHS} meses completos con gastos esenciales registrados. Escribe una cifra a mano mientras tanto.`,
  };
}

/* ───────────── Capacidad y reservas ───────────── */

export interface CapacityView {
  /** Ahorro registrado por mes completo (ingresos − gasto). */
  history: { month: string; savings: number }[];
  historicAverage: number | null;
  historicMinimum: number | null;
  /** Suma de las aportaciones mensuales de los objetivos activos. */
  committedMonthly: number;
  /** Suma de lo que necesitarían al mes para llegar a tiempo (solo los que tienen dato). */
  requiredMonthly: number;
  /** Fijos previstos que salen al mes (estimación de los planes). */
  fixedMonthly: number;
  availableCash: number | null;
  verdict: 'unknown' | 'comfortable' | 'tight' | 'insufficient';
  note: string;
}

export function capacity(input: { history: { month: string; savings: number }[]; committedMonthly: number; requiredMonthly: number; fixedMonthly: number; availableCash: number | null }): CapacityView {
  const rows = input.history.filter((row) => Number.isFinite(row.savings));
  const average = rows.length ? roundMoney(rows.reduce((sum, row) => sum + row.savings, 0) / rows.length) : null;
  const minimum = rows.length ? roundMoney(Math.min(...rows.map((row) => row.savings))) : null;
  const need = Math.max(input.committedMonthly, input.requiredMonthly);
  let verdict: CapacityView['verdict'] = 'unknown';
  if (average != null && rows.length >= 3) verdict = average >= need * 1.1 ? 'comfortable' : average >= need ? 'tight' : 'insufficient';
  return {
    history: rows,
    historicAverage: average,
    historicMinimum: minimum,
    committedMonthly: roundMoney(input.committedMonthly),
    requiredMonthly: roundMoney(input.requiredMonthly),
    fixedMonthly: roundMoney(input.fixedMonthly),
    availableCash: input.availableCash,
    verdict,
    note: verdict === 'unknown'
      ? 'Hacen falta al menos 3 meses completos registrados para comparar con tu ahorro real.'
      : 'Compara tu ahorro registrado (ya descontados gastos y fijos pagados) con lo que piden tus objetivos. No tiene en cuenta tu patrimonio: tener inversiones no significa poder aportar más cada mes.',
  };
}

export interface ReserveRow {
  accountId: string;
  name: string;
  balance: number | null;
  goals: { id: string; name: string; amount: number }[];
  assigned: number;
  /** Más asignado que saldo: aviso, no se bloquea nada. */
  over: boolean;
}

/**
 * Reservas: el dinero de una cuenta vinculada a varios objetivos se reparte como informa el usuario (saldo real de cada
 * plan); si los objetivos piden más de lo que hay, se avisa. Es informativo: no mueve dinero ni cambia el patrimonio.
 */
export function reserves(accounts: { id: string; name: string; balanceEur: number | null }[], goals: { id: string; name: string; accountIds: string[]; accumulated: number | null; targetAmount: number }[], availableCash: number | null): { rows: ReserveRow[]; reservedTotal: number; unassigned: number | null; shared: string[] } {
  const rows: ReserveRow[] = [];
  const shared: string[] = [];
  for (const account of accounts) {
    const mine = goals.filter((goal) => goal.accountIds.includes(account.id));
    if (!mine.length) continue;
    if (mine.length > 1) shared.push(account.name);
    // Con varias metas en la misma cuenta, cada una «reserva» lo que lleva acumulado sin pasar de su objetivo.
    const items = mine.map((goal) => ({ id: goal.id, name: goal.name, amount: roundMoney(Math.max(0, Math.min(goal.targetAmount, mine.length === 1 ? account.balanceEur ?? 0 : goal.accumulated ?? 0))) }));
    const assigned = roundMoney(items.reduce((sum, item) => sum + item.amount, 0));
    rows.push({ accountId: account.id, name: account.name, balance: account.balanceEur, goals: items, assigned, over: account.balanceEur != null && assigned > account.balanceEur + 0.004 });
  }
  const reservedTotal = roundMoney(rows.reduce((sum, row) => sum + Math.min(row.assigned, row.balance ?? row.assigned), 0));
  return { rows, reservedTotal, unassigned: availableCash == null ? null : roundMoney(availableCash), shared };
}

export function progressShare(goal: { accumulated: number | null; targetAmount: number }): number | null {
  return goal.accumulated == null ? null : shareOf(Math.min(goal.accumulated, goal.targetAmount), goal.targetAmount);
}

/** Fechas de ahorro del plan (el día elegido o el último del mes), estrictamente después de su inicio. */
export function savingsDates(plan: { startDate: string; savingsDay?: number | null }, from: string, to: string): string[] {
  const anchor = plan.savingsDay && plan.savingsDay >= 1 && plan.savingsDay <= 31 ? Math.round(plan.savingsDay) : 31;
  const out: string[] = [];
  let month = (from < plan.startDate ? plan.startDate : from).slice(0, 7);
  const last = to.slice(0, 7);
  while (month <= last) {
    const { days } = monthBounds(month);
    const date = `${month}-${String(Math.min(anchor, days)).padStart(2, '0')}`;
    if (date > plan.startDate && date >= from && date <= to) out.push(date);
    month = shiftMonth(month, 1);
  }
  return out;
}

