/**
 * 5.C — Servicio de Personal Finance. Lecturas acotadas por fechas (nunca todo el historial) y escrituras de
 * planificación (categorías, presupuestos, estado de fijos) con clave de idempotencia y transacción. No crea
 * movimientos, no toca saldos y no cambia avisos ni previsiones de los planes.
 */
import mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Budget } from '../models/Budget.js';
import { Category } from '../models/Category.js';
import { Movement } from '../models/Movement.js';
import { Plan } from '../models/Plan.js';
import { HttpError } from '../http.js';
import { roundMoney, toEur } from '../domain/finance.js';
import { classify } from '../domain/flows.js';
import type { ContractMeta } from '../domain/contracts.js';
import {
  budgetStatus,
  categoryKey,
  compareMonths,
  equivalentCost,
  evolution,
  monthBounds,
  monthSummary,
  occurrences,
  shiftMonth,
  type CategoryNode,
  type FixedItem,
  type OccurrenceStatus,
  type PfMove,
} from '../domain/personal-finance.js';
import { isInvestmentAccount } from './investments.js';
import { userToday } from './wealth.js';
import { savingsDates } from '../domain/planning.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import { requireIndexes } from './required-indexes.js';

/** Categorías de serie: las de siempre de la app más las de Personal Finance. Se pueden archivar o anidar. */
export const DEFAULT_CATEGORIES: CategoryNode[] = [
  { name: 'Alimentación', parent: null, kind: 'expense', archived: false },
  { name: 'Supermercado', parent: 'Alimentación', kind: 'expense', archived: false, essential: true },
  { name: 'Restaurantes', parent: 'Alimentación', kind: 'expense', archived: false },
  { name: 'Vivienda', parent: null, kind: 'expense', archived: false, essential: true },
  { name: 'Transporte', parent: null, kind: 'expense', archived: false, essential: true },
  { name: 'Vehículo', parent: 'Transporte', kind: 'expense', archived: false },
  { name: 'Salud', parent: null, kind: 'expense', archived: false, essential: true },
  { name: 'Ocio', parent: null, kind: 'expense', archived: false },
  { name: 'Viajes', parent: null, kind: 'expense', archived: false },
  { name: 'Suscripciones', parent: null, kind: 'expense', archived: false },
  { name: 'Compras', parent: null, kind: 'expense', archived: false },
  { name: 'Formación', parent: null, kind: 'expense', archived: false },
  { name: 'Comisiones', parent: null, kind: 'expense', archived: false },
  { name: 'Amortización', parent: null, kind: 'expense', archived: false },
  { name: 'Otros', parent: null, kind: 'both', archived: false },
  { name: 'Nómina', parent: null, kind: 'income', archived: false },
  { name: 'Intereses', parent: null, kind: 'income', archived: false },
  { name: 'Devolución', parent: null, kind: 'income', archived: false },
  { name: 'Inversión', parent: null, kind: 'both', archived: false },
  { name: 'Transferencia', parent: null, kind: 'both', archived: false },
];

export async function categoriesOf(userId: string): Promise<(CategoryNode & { custom: boolean })[]> {
  const stored = await Category.find({ userId }).lean();
  const byKey = new Map<string, CategoryNode & { custom: boolean }>();
  for (const item of DEFAULT_CATEGORIES) byKey.set(categoryKey(item.name), { ...item, custom: false });
  for (const doc of stored) {
    const base = byKey.get(doc.key);
    byKey.set(doc.key, { name: base?.name || doc.name, parent: doc.parent || null, kind: doc.kind as CategoryNode['kind'], archived: doc.archived === true, essential: doc.essential ?? base?.essential ?? false, custom: !base });
  }
  return [...byKey.values()];
}

type MoveDoc = {
  _id: unknown; type: string; date: string; amount: number; currency: string; eurPerUnit?: number | null; accountId: unknown;
  counterAccountId?: unknown; category?: string; description?: string; period?: { kind: string; from: string; to: string } | null; flowKind?: string | null;
};

/** Movimientos de un tramo de fechas ya clasificados (definición única de `flows.ts`). */
export async function loadPfMoves(userId: string, from: string, to: string): Promise<PfMove[]> {
  const [accounts, docs] = await Promise.all([
    Account.find({ userId }).select('kind tracking').lean(),
    Movement.find({ userId, date: { $gte: from, $lte: to } })
      .select('type date amount currency eurPerUnit accountId counterAccountId category description period flowKind')
      .lean(),
  ]);
  const invest = new Map(accounts.map((account) => [String(account._id), isInvestmentAccount(account)]));
  return (docs as unknown as MoveDoc[]).map((doc) => {
    const account = String(doc.accountId);
    const counter = doc.counterAccountId ? String(doc.counterAccountId) : null;
    const investAccount = invest.get(account) === true;
    const counterInvest = counter ? invest.get(counter) === true : null;
    const verdict = classify({ type: doc.type, category: doc.category, investAccount, counterInvest, flowKind: doc.flowKind });
    const cls = verdict.cls;
    const converted = toEur(doc.amount, doc.currency, doc.currency === 'EUR' ? null : doc.eurPerUnit ?? null);
    let investDirection: 1 | -1 | 0 = 0;
    if (cls === 'investment') {
      if (doc.type === 'transfer') investDirection = investAccount ? -1 : 1;
      else if (doc.type === 'deposit') investDirection = 1;
      else if (doc.type === 'withdrawal') investDirection = -1;
    }
    return {
      id: String(doc._id),
      type: doc.type,
      date: doc.date,
      eur: converted.ok ? converted.eur : null,
      category: doc.category || '',
      accountId: account,
      cls,
      investDirection,
      period: doc.period?.kind ? { kind: doc.period.kind, from: doc.period.from, to: doc.period.to } : null,
      description: doc.description || '',
      kind: verdict.kind,
      review: verdict.review,
    };
  });
}

function budgetRows(docs: { _id: unknown; category: string; amount: number; from: string; to?: string }[]) {
  return docs.map((doc) => ({ id: String(doc._id), category: doc.category, amount: doc.amount, from: doc.from, to: doc.to || null }));
}

export async function financeOverview(userId: string, month: string | null) {
  const today = await userToday(userId);
  const current = month || today.slice(0, 7);
  const start = monthBounds(shiftMonth(current, -11)).from;
  const end = monthBounds(current).to;
  const [moves, categories, budgets] = await Promise.all([
    loadPfMoves(userId, start, end),
    categoriesOf(userId),
    Budget.find({ userId, archived: { $ne: true } }).lean(),
  ]);
  const summary = monthSummary(moves, current, today, categories);
  const comparison = compareMonths(moves, current, today, categories);
  return {
    meta: { scope: 'finance.month', asOf: today, currency: 'EUR' } as ContractMeta,
    basis: 'Por la fecha contable de cada movimiento. Lo registrado; lo previsto va aparte (calendario).',
    summary,
    comparison: { ...comparison, current: undefined, previous: { from: comparison.previous.from, to: comparison.previous.to, income: comparison.previous.income, spending: comparison.previous.spending, savings: comparison.previous.savings } },
    evolution: evolution(moves, current, 12, today),
    budgets: budgetStatus(budgetRows(budgets), summary, categories),
    grouped: moves
      .filter((move) => move.period && move.date >= summary.from && move.date <= summary.to && move.cls === 'expense')
      .map((move) => ({ id: move.id, category: move.category, description: move.description, eur: move.eur, date: move.date, period: move.period })),
    coverage: { complete: summary.unknown === 0, missing: summary.unknown ? [`${summary.unknown} movimientos sin cambio a euros`] : [] },
    // MACROFASE 03 (2.1): clasificados solo por su categoría (convención antigua): se enseñan para confirmarlos.
    review: moves
      .filter((move) => move.review && move.date >= summary.from && move.date <= summary.to)
      .slice(0, 30)
      .map((move) => ({ id: move.id, date: move.date, type: move.type, category: move.category, description: move.description, eur: move.eur, kind: move.kind })),
  };
}

export async function budgetsFor(userId: string, month: string | null) {
  const today = await userToday(userId);
  const current = month || today.slice(0, 7);
  const bounds = monthBounds(current);
  const [moves, categories, budgets] = await Promise.all([
    loadPfMoves(userId, bounds.from, bounds.to),
    categoriesOf(userId),
    Budget.find({ userId, archived: { $ne: true } }).sort({ category: 1, from: 1 }).lean(),
  ]);
  const summary = monthSummary(moves, current, today, categories);
  return { month: current, budgets: budgetStatus(budgetRows(budgets), summary, categories), all: budgetRows(budgets) };
}

/* ───────────── Escrituras de planificación ───────────── */

export async function saveCategoryOnce(userId: string, input: { name: string; parent?: string | null; kind?: CategoryNode['kind']; archived?: boolean; essential?: boolean }, idem: IdempotencyRequest | null): Promise<Outcome<{ key: string }>> {
  // Sin el índice único no se escribe: dos altas a la vez podrían duplicar la categoría.
  await requireIndexes(Category, ['userId_1_key_1']);
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const key = categoryKey(input.name);
    if (!key) throw new HttpError(400, 'Ponle un nombre a la categoría.');
    const parent = input.parent ? input.parent.trim() : '';
    if (parent && categoryKey(parent) === key) throw new HttpError(400, 'Una categoría no puede estar dentro de sí misma.');
    const all = await categoriesOf(userId);
    if (parent) {
      const mother = all.find((item) => categoryKey(item.name) === categoryKey(parent));
      if (!mother) throw new HttpError(400, 'Esa categoría principal no existe.');
      if (mother.parent) throw new HttpError(400, 'Solo hay un nivel de subcategorías.');
      if (all.some((item) => item.parent && categoryKey(item.parent) === key)) throw new HttpError(400, 'Tiene subcategorías: no puede ser subcategoría de otra.');
    }
    const existing = all.find((item) => categoryKey(item.name) === key);
    await Category.updateOne(
      { userId, key },
      {
        $set: {
          name: existing?.name || input.name.trim(),
          parent: input.parent === undefined ? existing?.parent || '' : parent,
          kind: input.kind || existing?.kind || 'expense',
          archived: input.archived === undefined ? existing?.archived === true : input.archived,
          essential: input.essential === undefined ? existing?.essential === true : input.essential,
        },
      },
      { upsert: true, session },
    );
    return { key };
  });
}

function assertMonth(value: string, field: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new HttpError(400, `${field} tiene que ser un mes (AAAA-MM).`);
}

export async function createBudgetOnce(userId: string, input: { category: string; amount: number; from: string }, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  assertMonth(input.from, 'El mes de inicio');
  return idempotentTransaction(userId, idem, 201, async (session) => {
    const key = categoryKey(input.category);
    if (!key) throw new HttpError(400, 'Elige una categoría.');
    const open = await Budget.find({ userId, archived: { $ne: true } }).session(session).lean();
    const clash = open.find((row) => categoryKey(row.category) === key && (!row.to || row.to >= input.from));
    if (clash) throw new HttpError(409, 'Esa categoría ya tiene presupuesto en esos meses. Cambia su importe en lugar de crear otro.', 'budget_exists');
    const [doc] = await Budget.create([{ userId, category: input.category.trim(), amount: roundMoney(input.amount), from: input.from, to: '' }], { session });
    return { id: String(doc._id) };
  });
}

/** Cambiar el importe desde un mes: los meses anteriores conservan el suyo (se cierra el tramo y se abre otro). */
export async function changeBudgetOnce(userId: string, id: string, input: { amount?: number; fromMonth?: string; archived?: boolean }, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  if (input.fromMonth) assertMonth(input.fromMonth, 'El mes');
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const budget = await Budget.findOne({ _id: id, userId }).session(session);
    if (!budget || budget.archived) throw new HttpError(404, 'Ese presupuesto no existe.');
    if (input.archived) {
      budget.archived = true;
      await budget.save({ session });
      return { id };
    }
    if (input.amount == null) throw new HttpError(400, 'Escribe el importe.');
    const from = input.fromMonth || budget.from;
    if (from <= budget.from) {
      budget.amount = roundMoney(input.amount);
      await budget.save({ session });
      return { id };
    }
    if (budget.to && from > budget.to) throw new HttpError(400, 'Ese mes queda fuera de este presupuesto.');
    const end = budget.to;
    budget.to = shiftMonth(from, -1);
    await budget.save({ session });
    const [next] = await Budget.create([{ userId, category: budget.category, amount: roundMoney(input.amount), from, to: end || '' }], { session });
    return { id: String(next._id) };
  });
}

/* ───────────── Fijos, suscripciones y calendario ───────────── */

type PlanDoc = {
  _id: unknown; name: string; kind: string; startDate: string; linkedAccountIds?: unknown[];
  settled?: { key: string; done: boolean }[];
  recurring?: { _id: unknown; name: string; amount: number; dayOfMonth: number; direction?: string; paidDates?: string[] }[];
  intervals?: { _id: unknown; name: string; amount: number; everyWeeks: number; startDate: string; direction?: string; paidDates?: string[] }[];
  plannedExpenses?: { _id: unknown; name: string; amount: number; date: string; paid?: boolean; status?: string }[];
  incomes?: { _id: unknown; name: string; amount: number; date: string; status?: string; paid?: boolean }[];
};

async function fixedSource(userId: string) {
  const [plans, accounts] = await Promise.all([
    Plan.find({ userId, kind: { $ne: 'gastos' } }).select('name kind startDate linkedAccountIds settled recurring intervals plannedExpenses incomes fixedState monthlySavings savingsDay savingsPaid savingsSkipped targetAmount targetDate goalType goalStatus').lean(),
    Account.find({ userId }).select('name').lean(),
  ]);
  // MACROFASE 03 (2.2): el estado efectivo de cada fijo vive en el propio plan (`fixedState`), el mismo que leen la
  // previsión y los recordatorios.
  const meta = new Map<string, { category?: string; subscription?: boolean; accountId?: unknown; skippedDates?: string[]; cancelledFrom?: string }>();
  for (const plan of plans as unknown as (PlanDoc & { fixedState?: { kind: string; itemId: unknown; category?: string; subscription?: boolean; accountId?: unknown; skippedDates?: string[]; cancelledFrom?: string }[] })[]) {
    for (const row of plan.fixedState || []) meta.set(`${String(plan._id)}:${row.kind}:${String(row.itemId)}`, row);
  }
  const accountName = new Map(accounts.map((row) => [String(row._id), row.name]));
  const items: { plan: PlanDoc; item: FixedItem; category: string; subscription: boolean; accountId: string | null; settled: Set<string> }[] = [];
  for (const plan of plans as unknown as PlanDoc[]) {
    const settled = new Set((plan.settled || []).filter((row) => row.done).map((row) => row.key));
    const planAccount = (plan.linkedAccountIds || []).length === 1 ? String((plan.linkedAccountIds || [])[0]) : null;
    const push = (kind: 'recurring' | 'interval', raw: { _id: unknown; name: string; amount: number; direction?: string; paidDates?: string[]; dayOfMonth?: number; everyWeeks?: number; startDate?: string }) => {
      const extra = meta.get(`${String(plan._id)}:${kind}:${String(raw._id)}`);
      items.push({
        plan,
        settled,
        category: extra?.category || '',
        subscription: extra?.subscription === true,
        accountId: extra?.accountId ? String(extra.accountId) : planAccount,
        item: {
          id: String(raw._id),
          kind,
          name: raw.name,
          amount: raw.amount,
          direction: raw.direction === 'in' ? 'in' : 'out',
          dayOfMonth: raw.dayOfMonth,
          everyWeeks: raw.everyWeeks,
          startDate: raw.startDate,
          paidDates: raw.paidDates || [],
          skippedDates: extra?.skippedDates || [],
          cancelledFrom: extra?.cancelledFrom || null,
        },
      });
    };
    for (const row of plan.recurring || []) push('recurring', row);
    for (const row of plan.intervals || []) push('interval', row);
  }
  return { plans: plans as unknown as PlanDoc[], items, accountName };
}

function addDay(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export async function fixedOverview(userId: string) {
  const today = await userToday(userId);
  const { items, accountName } = await fixedSource(userId);
  const yearAgo = addDay(today, -365);
  const rows = items.map(({ plan, item, category, subscription, accountId, settled }) => {
    const ahead = occurrences(item, plan.startDate.slice(0, 10), settled, today, addDay(today, 400), today);
    const past = occurrences(item, plan.startDate.slice(0, 10), settled, yearAgo, addDay(today, -1), today);
    const next = ahead.find((row) => row.status === 'expected' || row.status === 'pending') || null;
    const confirmed = past.filter((row) => row.status === 'confirmed');
    const cost = equivalentCost(item);
    return {
      planId: String(plan._id),
      planName: plan.name,
      id: item.id,
      kind: item.kind,
      name: item.name,
      amount: item.amount,
      direction: item.direction,
      rhythm: item.kind === 'recurring' ? `Cada mes, día ${item.dayOfMonth}` : `Cada ${item.everyWeeks} semanas`,
      category,
      subscription,
      accountId,
      accountName: accountId ? accountName.get(accountId) || null : null,
      cancelledFrom: item.cancelledFrom,
      status: item.cancelledFrom && item.cancelledFrom <= today ? 'cancelled' : 'active',
      next,
      monthlyEstimate: cost.monthly,
      annualEstimate: cost.annual,
      /** Confirmados en los últimos 12 meses (con el importe previsto: Balance no sabe si cobraron otra cifra). */
      confirmedLastYear: { count: confirmed.length, eur: roundMoney(confirmed.length * item.amount) },
      pending: past.filter((row) => row.status === 'pending').map((row) => row.date),
    };
  });
  const subscriptions = rows.filter((row) => row.subscription && row.direction === 'out');
  const active = subscriptions.filter((row) => row.status === 'active');
  return {
    meta: { scope: 'finance.fixed', asOf: today, currency: 'EUR' } as ContractMeta,
    note: 'Estimaciones a partir de los fijos de tus planes. Archivar o cancelar aquí no da de baja nada en el proveedor.',
    fixed: rows,
    subscriptions: {
      items: subscriptions,
      monthlyEstimate: roundMoney(active.reduce((sum, row) => sum + row.monthlyEstimate, 0)),
      annualEstimate: roundMoney(active.reduce((sum, row) => sum + row.annualEstimate, 0)),
    },
  };
}

export interface CalendarEvent {
  date: string;
  name: string;
  amount: number;
  direction: 'in' | 'out';
  status: OccurrenceStatus;
  source: 'fixed' | 'planned' | 'income' | 'goal' | 'goal-target';
  planId: string;
  planName: string;
  itemId: string;
  kind?: 'recurring' | 'interval';
  subscription?: boolean;
  category?: string;
}

export async function calendar(userId: string, from: string, to: string) {
  const today = await userToday(userId);
  const { plans, items } = await fixedSource(userId);
  const events: CalendarEvent[] = [];
  for (const { plan, item, category, subscription, settled } of items) {
    for (const row of occurrences(item, plan.startDate.slice(0, 10), settled, from, to, today)) {
      events.push({ date: row.date, name: item.name, amount: item.amount, direction: item.direction, status: row.status, source: 'fixed', planId: String(plan._id), planName: plan.name, itemId: item.id, kind: item.kind, subscription, category });
    }
  }
  for (const plan of plans) {
    for (const row of plan.plannedExpenses || []) {
      const date = String(row.date).slice(0, 10);
      if (date < from || date > to) continue;
      const done = row.paid === true || (plan.settled || []).some((entry) => entry.done && entry.key === `expense:${String(row._id)}`);
      events.push({ date, name: row.name, amount: row.amount, direction: 'out', status: done ? 'confirmed' : date <= today ? 'pending' : 'expected', source: 'planned', planId: String(plan._id), planName: plan.name, itemId: String(row._id) });
    }
    for (const row of plan.incomes || []) {
      const date = String(row.date).slice(0, 10);
      if (date < from || date > to) continue;
      const done = row.status === 'confirmed' && (row.paid === true || date <= today);
      events.push({ date, name: row.name, amount: row.amount, direction: 'in', status: done ? 'confirmed' : date <= today ? 'pending' : 'expected', source: 'income', planId: String(plan._id), planName: plan.name, itemId: String(row._id) });
    }
  }
  // 5.D (A.7): aportaciones de los objetivos y sus fechas objetivo, en el mismo calendario (no hay otro).
  for (const raw of plans) {
    const plan = raw as PlanDoc & { monthlySavings?: number; savingsDay?: number | null; savingsPaid?: string[]; savingsSkipped?: string[]; targetAmount?: number; targetDate?: string; goalStatus?: string };
    if (plan.kind !== 'patrimonio' || plan.goalStatus === 'archived' || plan.goalStatus === 'paused') continue;
    if ((plan.monthlySavings || 0) > 0) {
      for (const date of savingsDates({ startDate: plan.startDate, savingsDay: plan.savingsDay ?? null }, from, to)) {
        const done = (plan.savingsPaid || []).includes(date) || (plan.settled || []).some((entry) => entry.done && entry.key === `savings:${date}`);
        const status: OccurrenceStatus = (plan.savingsSkipped || []).includes(date) ? 'skipped' : done ? 'confirmed' : date <= today ? 'pending' : 'expected';
        events.push({ date, name: `Aportación · ${plan.name}`, amount: plan.monthlySavings as number, direction: 'out', status, source: 'goal', planId: String(plan._id), planName: plan.name, itemId: `savings:${date}` });
      }
    }
    if (plan.targetDate && plan.targetDate >= from && plan.targetDate <= to) {
      events.push({ date: plan.targetDate, name: `Fecha objetivo · ${plan.name}`, amount: plan.targetAmount || 0, direction: 'in', status: 'expected', source: 'goal-target', planId: String(plan._id), planName: plan.name, itemId: 'target' });
    }
  }
  events.sort((a, b) => (a.date === b.date ? a.name.localeCompare(b.name) : a.date < b.date ? -1 : 1));
  // Las fechas objetivo son hitos, no dinero que entre: fuera de los totales previstos.
  const expected = events.filter((row) => (row.status === 'expected' || row.status === 'pending') && row.source !== 'goal-target');
  return {
    meta: { scope: 'finance.calendar', asOf: today, currency: 'EUR' } as ContractMeta,
    from,
    to,
    events,
    /** Solo lo previsto o pendiente; nunca mezclado con lo registrado. */
    expectedOut: roundMoney(expected.filter((row) => row.direction === 'out').reduce((sum, row) => sum + row.amount, 0)),
    expectedIn: roundMoney(expected.filter((row) => row.direction === 'in').reduce((sum, row) => sum + row.amount, 0)),
  };
}

export type FixedAction = 'skip' | 'unskip' | 'cancel' | 'reactivate' | 'tag';

export async function fixedStateOnce(
  userId: string,
  input: { planId: string; kind: 'recurring' | 'interval'; itemId: string; action: FixedAction; date?: string; category?: string; subscription?: boolean; accountId?: string | null },
  idem: IdempotencyRequest | null,
): Promise<Outcome<{ ok: true }>> {
  const today = await userToday(userId);
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const plan = await Plan.findOne({ _id: input.planId, userId, kind: { $ne: 'gastos' } }).session(session);
    const list = (input.kind === 'recurring' ? plan?.recurring : plan?.intervals) || [];
    if (!plan || !list.some((row) => String(row._id) === input.itemId)) throw new HttpError(404, 'Ese fijo no está en el plan.');
    if (input.accountId) {
      const own = await Account.exists({ _id: input.accountId, userId }).session(session);
      if (!own) throw new HttpError(400, 'Esa cuenta no existe.');
    }
    let row = plan.fixedState.find((entry) => entry.kind === input.kind && String(entry.itemId) === input.itemId);
    if (!row) {
      plan.fixedState.push({ kind: input.kind, itemId: new mongoose.Types.ObjectId(input.itemId) });
      row = plan.fixedState[plan.fixedState.length - 1];
    }
    if (input.action === 'skip' || input.action === 'unskip') {
      if (!input.date) throw new HttpError(400, 'Falta la fecha.');
      const dates = new Set(row.skippedDates || []);
      if (input.action === 'skip') dates.add(input.date);
      else dates.delete(input.date);
      row.skippedDates = [...dates].sort();
    } else if (input.action === 'cancel') {
      row.cancelledFrom = input.date || today;
    } else if (input.action === 'reactivate') {
      row.cancelledFrom = '';
    } else {
      if (input.category !== undefined) row.category = input.category.trim();
      if (input.subscription !== undefined) row.subscription = input.subscription;
      if (input.accountId !== undefined) row.accountId = input.accountId ? new mongoose.Types.ObjectId(input.accountId) : null;
    }
    await plan.save({ session });
    return { ok: true as const };
  });
}

/** «Repetir» de la Entrada rápida: los últimos agrupados del usuario (consulta acotada, no todo el historial). */
export async function quickRecent(userId: string) {
  const docs = await Movement.find({ userId, type: { $in: ['income', 'expense'] }, 'period.kind': { $exists: true } })
    .sort({ date: -1, createdAt: -1 })
    .limit(40)
    .select('type amount date category description accountId period')
    .lean();
  return { movements: docs };
}
