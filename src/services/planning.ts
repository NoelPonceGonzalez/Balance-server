/**
 * 5.D — Servicio de Financial Planning. Lee los planes de ahorro de siempre (kind «patrimonio») y los cruza con el
 * dinero real (cuentas vinculadas o saldo escrito), el gasto registrado, los fijos y la liquidez. Solo lectura, salvo
 * los datos del objetivo (tipo, estado, prioridad, meses del fondo), que se guardan con clave y transacción.
 * Ninguna simulación escribe nada.
 */
import { Account } from '../models/Account.js';
import { Plan } from '../models/Plan.js';
import { HttpError } from '../http.js';
import { roundMoney } from '../domain/finance.js';
import type { ContractMeta } from '../domain/contracts.js';
import { categoryKey, equivalentCost, monthBounds, monthSummary, shiftMonth, type CategoryNode } from '../domain/personal-finance.js';
import {
  GOAL_LABEL,
  capacity,
  emergencyFund,
  goalProgress,
  reserves,
  scenarios,
  type GoalInput,
  type GoalStatus,
  type GoalType,
  type SimulationInput,
  savingsDates,
} from '../domain/planning.js';
import { categoriesOf, loadPfMoves } from './personal-finance.js';
import { financialLines, userToday } from './wealth.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';

type PlanDoc = {
  _id: unknown; name: string; kind: string; startDate: string; targetAmount: number; targetDate: string; monthlySavings: number;
  savingsDay?: number | null; savingsPaid?: string[]; savingsSkipped?: string[]; savingsAdjustments?: { date: string; amount: number }[];
  manualRealBalance?: number | null; linkedAccountIds?: unknown[]; goalType?: string; goalStatus?: string; goalPriority?: number; emergencyMonths?: number;
  incomes?: { name: string; amount: number; date: string; status?: string; surprise?: boolean }[];
  recurring?: { _id: unknown; amount: number; direction?: string }[];
  intervals?: { _id: unknown; amount: number; everyWeeks: number; direction?: string }[];
  fixedState?: { kind: string; itemId: unknown; cancelledFrom?: string }[];
  members?: unknown[];
};

function goalOf(plan: PlanDoc, balances: Map<string, number | null>, today: string): GoalInput {
  const links = (plan.linkedAccountIds || []).map(String);
  let accumulated: number | null = null;
  let source: GoalInput['accumulatedSource'] = 'none';
  if (links.length) {
    const values = links.map((id) => balances.get(id));
    if (values.every((value) => value != null)) {
      accumulated = roundMoney(values.reduce((sum: number, value) => sum + (value as number), 0));
      source = 'accounts';
    }
  } else if (plan.manualRealBalance != null) {
    accumulated = plan.manualRealBalance;
    source = 'manual';
  }
  const adjustments = new Map((plan.savingsAdjustments || []).map((row) => [row.date.slice(0, 10), row.amount]));
  const skipped = new Set(plan.savingsSkipped || []);
  const paid = (plan.savingsPaid || []).filter((date) => date <= today);
  const contributed = roundMoney(paid.reduce((sum, date) => sum + (adjustments.get(date) ?? plan.monthlySavings), 0));
  const extra = roundMoney((plan.incomes || []).filter((row) => row.surprise && row.status !== 'expected' && row.date.slice(0, 10) <= today).reduce((sum, row) => sum + row.amount, 0));
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const future = plan.monthlySavings > 0 && plan.targetDate >= tomorrow ? savingsDates(plan, tomorrow, plan.targetDate).filter((date) => !skipped.has(date)) : [];
  const expectedExtra = (plan.incomes || []).filter((row) => row.status === 'expected' && row.date.slice(0, 10) > today).reduce((sum, row) => sum + row.amount, 0);
  return {
    id: String(plan._id),
    name: plan.name,
    goalType: (plan.goalType as GoalType) || 'savings',
    status: (plan.goalStatus as GoalStatus) || 'active',
    priority: plan.goalPriority ?? null,
    targetAmount: plan.targetAmount,
    targetDate: plan.targetDate,
    accumulated,
    accumulatedSource: source,
    monthlySavings: plan.monthlySavings,
    contributedConfirmed: contributed,
    extraordinaryConfirmed: extra,
    contributionsExpected: roundMoney(future.reduce((sum, date) => sum + (adjustments.get(date) ?? plan.monthlySavings), 0) + expectedExtra),
    accountIds: links,
  };
}

/** Gasto esencial por mes completo: categorías marcadas como esenciales (y sus subcategorías). */
function essentialMonths(moves: Awaited<ReturnType<typeof loadPfMoves>>, categories: CategoryNode[], months: string[]) {
  const essential = new Set<string>();
  for (const item of categories) if (item.essential) essential.add(categoryKey(item.name));
  for (const item of categories) if (item.parent && essential.has(categoryKey(item.parent))) essential.add(categoryKey(item.name));
  // Un mes sin ningún movimiento registrado no es un mes «sin gasto»: es un mes sin datos, y no entra en la media.
  return months.flatMap((month) => {
    const { from, to } = monthBounds(month);
    if (!moves.some((move) => move.date >= from && move.date <= to)) return [];
    const total = moves
      .filter((move) => move.date >= from && move.date <= to && move.eur != null && (move.cls === 'expense' || move.cls === 'refund') && essential.has(categoryKey(move.category.replace(/^(devoluci[oó]n|reembolso)\s*[·:-]?\s*/i, ''))))
      .reduce((sum, move) => sum + (move.cls === 'refund' ? -(move.eur as number) : (move.eur as number)), 0);
    return [{ month, essential: roundMoney(total) }];
  });
}

export async function planningOverview(userId: string) {
  const today = await userToday(userId);
  const lastComplete = shiftMonth(today.slice(0, 7), -1);
  const months = Array.from({ length: 6 }, (_, index) => shiftMonth(lastComplete, -5 + index));
  const [plans, accounts, moves, categories, lines] = await Promise.all([
    Plan.find({ userId, kind: { $ne: 'gastos' } }).lean(),
    Account.find({ userId, archived: { $ne: true } }).select('name currency balance eurPerUnit').lean(),
    loadPfMoves(userId, monthBounds(months[0]).from, monthBounds(lastComplete).to),
    categoriesOf(userId),
    financialLines(userId, today, false),
  ]);
  const balances = new Map<string, number | null>(accounts.map((account) => [String(account._id), account.currency === 'EUR' ? account.balance : account.eurPerUnit && account.eurPerUnit > 0 ? roundMoney(account.balance * account.eurPerUnit) : null]));
  const docs = plans as unknown as PlanDoc[];
  const goalDocs = docs.filter((plan) => plan.kind === 'patrimonio' && plan.goalStatus !== 'archived');
  const goals = goalDocs.map((plan) => {
    const input = goalOf(plan, balances, today);
    return { ...input, label: GOAL_LABEL[input.goalType], shared: (plan.members || []).length > 0, progress: goalProgress(input, today) };
  });
  const active = goals.filter((goal) => goal.status === 'active' && !goal.progress.reached);
  // Solo meses con algo registrado: un mes vacío no es «ahorro cero», es falta de datos.
  const history = months
    .filter((month) => { const { from, to } = monthBounds(month); return moves.some((move) => move.date >= from && move.date <= to); })
    .map((month) => ({ month, savings: monthSummary(moves, month, today, categories).savings }));
  let fixedMonthly = 0;
  for (const plan of docs) {
    for (const [kind, list] of [['recurring', plan.recurring || []], ['interval', plan.intervals || []]] as const) {
      for (const item of list) {
        if (item.direction === 'in') continue;
        const state = (plan.fixedState || []).find((row) => row.kind === kind && String(row.itemId) === String(item._id));
        if (state?.cancelledFrom && state.cancelledFrom <= today) continue;
        fixedMonthly += equivalentCost({ kind, amount: item.amount, everyWeeks: 'everyWeeks' in item ? item.everyWeeks : undefined }).monthly;
      }
    }
  }
  const available = lines.lines.filter((line) => line.liquidity === 'available').reduce<number | null>((sum, line) => (sum == null || line.eur == null ? null : roundMoney(sum + line.eur)), 0);
  const emergency = goals.filter((goal) => goal.goalType === 'emergency').map((goal) => {
    const plan = goalDocs.find((row) => String(row._id) === goal.id) as PlanDoc;
    return { id: goal.id, name: goal.name, linkedAccounts: goal.accountIds.length, ...emergencyFund({ months: essentialMonths(moves, categories, months), targetMonths: plan.emergencyMonths || 6, manualTarget: plan.emergencyMonths ? null : plan.targetAmount > 0 ? plan.targetAmount : null, current: goal.accumulated }) };
  });
  return {
    meta: { scope: 'planning', asOf: today, currency: 'EUR' } as ContractMeta,
    basis: 'Acumulado = dinero real de las cuentas vinculadas o el saldo real escrito. Aportado y previsto van separados. Asignar dinero a un objetivo no cambia el patrimonio.',
    goals,
    emergency,
    capacity: capacity({
      history,
      committedMonthly: active.reduce((sum, goal) => sum + goal.monthlySavings, 0),
      requiredMonthly: active.reduce((sum, goal) => sum + (goal.progress.requiredMonthly ?? 0), 0),
      fixedMonthly,
      availableCash: available,
    }),
    reserves: reserves(
      accounts.map((account) => ({ id: String(account._id), name: account.name, balanceEur: balances.get(String(account._id)) ?? null })),
      goals.filter((goal) => goal.status !== 'archived').map((goal) => ({ id: goal.id, name: goal.name, accountIds: goal.accountIds, accumulated: goal.accumulated, targetAmount: goal.targetAmount })),
      available,
    ),
    essentialCategories: categories.filter((item) => item.essential && !item.archived).map((item) => item.name),
  };
}

export function simulate(input: SimulationInput) {
  if (!(input.remaining >= 0) || !Number.isFinite(input.remaining)) throw new HttpError(400, 'Lo que falta no es válido.');
  if (input.annualReturn != null && (!Number.isFinite(input.annualReturn) || input.annualReturn < -0.5 || input.annualReturn > 0.5)) throw new HttpError(400, 'La rentabilidad hipotética tiene que estar entre −50 % y 50 %.');
  return { scenarios: scenarios(input), note: 'Simulación: no cambia el plan ni apunta nada. Sin rentabilidad salvo la que escribas, que no está garantizada.' };
}

export async function updateGoalOnce(userId: string, planId: string, fields: Record<string, unknown>, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const plan = await Plan.findOne({ _id: planId, userId, kind: 'patrimonio' }).session(session);
    if (!plan) throw new HttpError(404, 'Ese objetivo no existe.');
    for (const [key, value] of Object.entries(fields)) plan.set(key, value);
    await plan.save({ session });
    return { id: planId };
  });
}
