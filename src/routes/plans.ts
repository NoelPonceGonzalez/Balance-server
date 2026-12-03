import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { Plan } from '../models/Plan.js';
import { budgetOf, netsAfterConfirmed, splitTrip, transfersOf } from '../domain/split.js';
import { CONTEXT_LABEL, SHARED_CONTEXTS, partialPayment, preservesNets, sharedBudget, simplifyDebts, splitShares, toCents, type SharedContext, type SplitRule } from '../domain/together.js';
import { Account } from '../models/Account.js';
import { User } from '../models/User.js';
import { Notification } from '../models/Notification.js';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, HttpError } from '../http.js';
import { asDay, asId, asMoney, asOptionalMoney, asPicture, asReceipt, asText } from '../validate.js';
import { todayKey } from '../domain/finance.js';
import { forecastForPlan, forecastPlanList, insertMovement, recordSnapshot, releasePlanCash, removeMovementInSession, updateMovementInSession } from '../services/ledger.js';
import { Movement } from '../models/Movement.js';
import { idempotentTransaction } from '../services/idempotency.js';
import type mongoose from 'mongoose';
import { listDueFixed, remindDuePayments } from '../services/plan-reminders.js';
import { afterBuyChange, breakEvenTarget, changeBuyInSession, editBuy, fillRefs, investView, livePriceForBuy, markBuyInSession, readBuys, readWatch, syncInvestPlan } from '../services/invest-watch.js';
import { readOwnReceipt, readReceipt, saveReceiptOnce } from '../services/receipts.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import { amountFormat } from '../domain/money-text.js';

const router = Router();
router.use(authenticateToken);
router.use(requireGate);

/** Justificante de un tique personal (3.F, RF6): solo su dueño. Antes de `/:id` para que no lo confunda con un plan. */
router.get(
  '/receipts/:receiptId',
  asyncRoute(async (req, res) => {
    res.json({ receipt: await readOwnReceipt(owner(req as AuthRequest), String(req.params.receiptId)) });
  }),
);

function owner(req: AuthRequest) {
  return req.userId as string;
}

const PERSON_COLORS = ['#ea580c', '#2563eb', '#16a34a', '#db2777', '#7c3aed', '#0891b2', '#ca8a04', '#e11d48', '#4f46e5', '#0f766e'];

function joinCodeOk(code: string): boolean {
  return /^[A-Za-z0-9_-]{8,24}$/.test(code);
}

function countsInBudget(value: unknown): boolean {
  return value !== false;
}

function splitOf(plan: {
  members?: { userId: unknown; name: string; color: string; contributed?: number; pocket?: number }[];
  tripExpenses?: { paidBy: unknown; amount: number; splitAmong?: unknown[]; counts?: boolean; shares?: { userId: unknown; amount: number }[] | null }[];
  settlements?: { status?: string; fromId: unknown; toId: unknown; amount: number }[];
}) {
  const members = plan.members || [];
  const expenses = plan.tripExpenses || [];
  const live = splitTrip(
    members.map((member) => ({
      id: String(member.userId),
      name: member.name,
      color: member.color,
      contributed: member.contributed || 0,
    })),
    expenses.map((expense) => ({
      paidBy: String(expense.paidBy),
      amount: expense.amount,
      splitAmong: (expense.splitAmong || []).map((id) => String(id)),
      shares: sharesOf(expense),
    })),
  );
  const budget = budgetOf(
    members.map((member) => ({ id: String(member.userId), pocket: member.pocket || 0 })),
    expenses.map((expense) => ({
      amount: expense.amount,
      splitAmong: (expense.splitAmong || []).map((id) => String(id)),
      counts: countsInBudget(expense.counts),
      shares: sharesOf(expense),
    })),
  );
  const confirmed = (plan.settlements || []).filter((row) => row.status === 'confirmed');
  if (confirmed.length === 0) return { ...live, budget };
  const people = netsAfterConfirmed(live.people, confirmed.map((row) => ({
    fromId: String(row.fromId),
    toId: String(row.toId),
    amount: row.amount,
  })));
  return { ...live, people, transfers: transfersOf(people), budget };
}

/** 5.G: partes exactas guardadas de un gasto (importes o porcentajes), en euros. */
function sharesOf(expense: { shares?: { userId: unknown; amount: number }[] | null }): { id: string; amount: number }[] | undefined {
  return expense.shares && expense.shares.length ? expense.shares.map((share) => ({ id: String(share.userId), amount: share.amount })) : undefined;
}

/**
 * 5.G: reparto pedido para un gasto. A partes iguales (o sin indicar) sigue el camino de siempre (`splitAmong` y su
 * política de céntimos); por importes o porcentajes se resuelve aquí en partes exactas que suman el gasto.
 */
function readSplit(plan: { members: { userId: unknown }[] }, amount: number, raw: unknown): { splitMode: 'amounts' | 'percent'; shares: { userId: string; amount: number; percent?: number }[] } | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'object') throw new HttpError(400, 'El reparto no es válido.', 'invalid_split');
  const value = raw as Record<string, unknown>;
  if (value.mode === 'equal' || value.mode == null) return null;
  if (value.mode !== 'amounts' && value.mode !== 'percent') throw new HttpError(400, 'El reparto tiene que ser a partes iguales, por importes o por porcentajes.', 'invalid_split');
  const values = (value.values || {}) as Record<string, unknown>;
  const numbers: Record<string, number> = {};
  for (const [id, part] of Object.entries(values)) {
    memberId(plan, id, 'Quién entra en el gasto');
    const number = Number(part);
    if (!Number.isFinite(number)) throw new HttpError(400, 'Cada parte tiene que ser un número.', 'invalid_split');
    numbers[id] = number;
  }
  const rule: SplitRule = value.mode === 'amounts' ? { mode: 'amounts', values: numbers } : { mode: 'percent', values: numbers };
  const order = plan.members.map((item) => String(item.userId));
  const result = splitShares(toCents(amount), rule, order);
  if (!result.ok) throw new HttpError(400, result.error, 'invalid_split');
  return {
    splitMode: value.mode,
    shares: [...result.shares].filter(([, cents]) => cents > 0).map(([userId, cents]) => ({ userId, amount: cents / 100, ...(value.mode === 'percent' ? { percent: numbers[userId] } : {}) })),
  };
}

function tripPhase(plan: { tripStatus?: string }): 'active' | 'settling' | 'done' {
  if (plan.tripStatus === 'settling' || plan.tripStatus === 'done') return plan.tripStatus;
  return 'active';
}

function assertOpen(plan: { tripStatus?: string }) {
  if (tripPhase(plan) !== 'active') throw new HttpError(400, 'El reparto está cerrado. El creador puede reabrirlo para corregir un gasto.');
}

const EXPENSE_KINDS = ['Comida', 'Transporte', 'Casa', 'Ocio', 'Otro'];

function expenseKind(value: unknown): string {
  return typeof value === 'string' && EXPENSE_KINDS.includes(value) ? value : '';
}

function expenseAmong(plan: { members: { userId: unknown }[] }, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const ids = value.map((id) => memberId(plan, id, 'Quién entra en el gasto'));
  const unique = [...new Set(ids)];
  if (unique.length >= plan.members.length) return [];
  return unique;
}

async function loadTrip(userId: string, id: string, session: mongoose.ClientSession | null = null) {
  const plan = await Plan.findOne({
    _id: asId(id, 'El plan'),
    kind: 'gastos',
    $or: [{ userId }, { 'members.userId': userId }],
  }).session(session);
  if (!plan) throw new HttpError(404, 'Ese reparto no está.');
  if (!plan.settlements) plan.set('settlements', []);
  if (!plan.tripActivity) plan.set('tripActivity', []);
  return plan;
}

function optionalId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value) ? value : undefined;
}

function readDates(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'Las fechas marcadas no son válidas.');
  return value.map((item) => asDay(item, 'La fecha marcada'));
}

function readEvents(value: unknown, withStatus: boolean) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'La lista de importes no es válida.');
  return value.map((item) => {
    const row = item as Record<string, unknown>;
    const status = row.status === 'expected' ? 'expected' : 'confirmed';
    const id = optionalId(row.id);
    return {
      ...(id ? { _id: id } : {}),
      name: asText(row.name, 'El concepto', 80),
      amount: asMoney(row.amount, 'El importe'),
      date: asDay(row.date, 'La fecha'),
      paid: row.paid === true,
      surprise: row.surprise === true,
      automatic: row.automatic === true,
      image: asPicture(row.image),
      ...(withStatus ? { status } : {}),
    };
  });
}

const GOAL_TYPES = ['emergency', 'home', 'vehicle', 'travel', 'purchase', 'savings', 'custom'];
const GOAL_STATUSES = ['active', 'paused', 'achieved', 'archived'];

export function readGoal(body: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  if (body.goalType !== undefined) {
    if (body.goalType !== null && !GOAL_TYPES.includes(String(body.goalType))) throw new HttpError(400, 'El tipo de objetivo no es válido.');
    out.goalType = body.goalType || undefined;
  }
  if (body.goalStatus !== undefined) {
    if (body.goalStatus !== null && !GOAL_STATUSES.includes(String(body.goalStatus))) throw new HttpError(400, 'El estado del objetivo no es válido.');
    out.goalStatus = body.goalStatus || undefined;
  }
  if (body.goalPriority !== undefined) {
    const value = body.goalPriority == null || body.goalPriority === '' ? undefined : Math.round(Number(body.goalPriority));
    if (value != null && !(value >= 1 && value <= 5)) throw new HttpError(400, 'La prioridad va de 1 a 5.');
    out.goalPriority = value;
  }
  if (body.emergencyMonths !== undefined) {
    const value = body.emergencyMonths == null || body.emergencyMonths === '' ? undefined : Math.round(Number(body.emergencyMonths));
    if (value != null && !(value >= 1 && value <= 24)) throw new HttpError(400, 'Los meses del fondo van de 1 a 24.');
    out.emergencyMonths = value;
  }
  return out;
}

function readPlan(body: Record<string, unknown>) {
  const recurring = Array.isArray(body.recurring) ? body.recurring : [];
  const intervals = Array.isArray(body.intervals) ? body.intervals : [];
  const scenarios = Array.isArray(body.scenarios) ? body.scenarios : [];
  return {
    name: asText(body.name, 'El nombre', 80),
    kind: body.kind === 'liquidez' || body.kind === 'inversion' ? body.kind : 'patrimonio',
    field: asText(body.field, 'El campo', 40, false),
    salary: asMoney(body.salary ?? 0, 'La nómina', true),
    salaryAccountId: body.salaryAccountId ? asId(body.salaryAccountId, 'La cuenta de la nómina') : null,
    savingsDay: body.savingsDay == null || body.savingsDay === '' ? null : Math.min(31, Math.max(1, Math.round(asMoney(body.savingsDay, 'El día de ahorro')))),
    openingBalance: asMoney(body.openingBalance ?? 0, 'El saldo inicial', true),
    startDate: asDay(body.startDate, 'La fecha de inicio'),
    targetAmount: asMoney(body.targetAmount ?? 0, 'El objetivo', body.kind === 'inversion' && Array.isArray(body.buys)),
    targetDate: asDay(body.targetDate, 'La fecha objetivo'),
    // 5.D: datos de objetivo solo si vienen (editar un plan sin ellos no los borra).
    ...readGoal(body),
    monthlySavings: asMoney(body.monthlySavings ?? 0, 'El ahorro mensual', true),
    linkedAccountIds: Array.isArray(body.linkedAccountIds) ? body.linkedAccountIds.map((id) => asId(id, 'La cuenta')) : [],
    manualRealBalance: asOptionalMoney(body.manualRealBalance, 'El saldo real'),
    recurring: recurring.map((item) => {
      const row = item as Record<string, unknown>;
      const day = asMoney(row.dayOfMonth, 'El día del mes');
      if (day > 31) throw new HttpError(400, 'El día del mes no puede pasar de 31.');
      const id = optionalId(row.id);
      return {
        ...(id ? { _id: id } : {}),
        name: asText(row.name, 'El gasto', 80),
        amount: asMoney(row.amount, 'El importe'),
        dayOfMonth: Math.round(day),
        direction: row.direction === 'in' ? 'in' : 'out',
        paidDates: readDates(row.paidDates),
      };
    }),
    intervals: intervals.map((item) => {
      const row = item as Record<string, unknown>;
      const weeks = Math.round(asMoney(row.everyWeeks, 'Las semanas'));
      if (weeks > 52) throw new HttpError(400, 'El intervalo no puede pasar de 52 semanas.');
      const id = optionalId(row.id);
      return {
        ...(id ? { _id: id } : {}),
        name: asText(row.name, 'El gasto', 80),
        amount: asMoney(row.amount, 'El importe'),
        everyWeeks: weeks,
        startDate: asDay(row.startDate, 'La fecha de inicio del gasto'),
        direction: row.direction === 'in' ? 'in' : 'out',
        paidDates: readDates(row.paidDates),
      };
    }),
    plannedExpenses: readEvents(body.plannedExpenses, false),
    incomes: readEvents(body.incomes, true),
    scenarios: scenarios.map((item) => {
      const row = item as Record<string, unknown>;
      return { name: asText(row.name, 'El escenario', 80), monthlySavings: asMoney(row.monthlySavings ?? 0, 'El ahorro del escenario', true) };
    }),
  };
}

/** Un plan de inversión con compras por tandas lleva su vigilancia y su meta es volver a positivo. */
async function withBuys(userId: string, body: Record<string, unknown>, data: ReturnType<typeof readPlan>, previous: Parameters<typeof readWatch>[1], previousBuys: Parameters<typeof readBuys>[1] = []) {
  if (data.kind !== 'inversion' || !Array.isArray(body.buys)) return data;
  const buys = readBuys(body.buys, previousBuys);
  const user = await User.findById(userId).select('timezone');
  const today = todayKey(user?.timezone || 'Europe/Madrid');
  const watch = await fillRefs(buys, readWatch(body.watch, previous), today);
  const targetAmount = await breakEvenTarget(userId, data.linkedAccountIds[0] || null, buys);
  return { ...data, field: data.field || 'Cripto', targetAmount, buys, watch };
}

router.post(
  '/:id/compra',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const planId = asId(req.params.id, 'El plan') as string;
    const buyId = asText(body.buyId, 'La compra', 40);
    const done = body.done === true;
    const given = body.priceEur == null || body.priceEur === '' ? null : asMoney(body.priceEur, 'El precio de la compra');
    // B027: con clave. Sin precio se toma el de ahora, y un reintento con otra hora pisaría ese precio: el reintento
    // devuelve lo guardado. El precio se busca antes de la transacción (llamada externa).
    const price = done && given == null ? await livePriceForBuy(userId, planId, buyId) : given;
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${planId}/compra`, body), 200, async (session) => {
      await markBuyInSession(session, userId, planId, buyId, done, price);
      return { planId };
    });
    const plan = await Plan.findOne({ _id: planId, userId });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!outcome.replayed) await syncInvestPlan(plan, true);
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.patch(
  '/:id/tanda/:buyId',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const change = { amount: asMoney(body.amount, 'El importe de la tanda'), date: body.date ? asDay(body.date, 'La fecha de la tanda') : '' };
    const plan = await editBuy(userId, asId(req.params.id, 'El plan') as string, asText(req.params.buyId, 'La tanda', 40), change);
    const forecast = await forecastForPlan(plan, userId);
    res.json({ plan, forecast });
  }),
);

router.delete(
  '/:id/tanda/:buyId',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const planId = asId(req.params.id, 'El plan') as string;
    const buyId = asText(req.params.buyId, 'La tanda', 40);
    // B027: con clave, repetir tras perder la respuesta devuelve lo mismo en vez de «esa tanda no está».
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `DELETE /api/plans/${planId}/tanda/${buyId}`, {}), 200, async (session) => {
      await changeBuyInSession(session, userId, planId, buyId, null);
      return { planId };
    });
    const plan = await Plan.findOne({ _id: planId, userId });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!outcome.replayed) await afterBuyChange(userId, plan, buyId);
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.get(
  '/',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plansPromise = Plan.find({ $or: [{ userId }, { 'members.userId': userId }] }).sort({ createdAt: -1 });
    const remindPromise = remindDuePayments(userId);
    const plans = await plansPromise;
    for (const plan of plans) if (String(plan.userId) === userId) await syncInvestPlan(plan);
    const withForecast = await forecastPlanList(userId, plans);
    await remindPromise;
    const invests = await Promise.all(withForecast.map((row) => (row.plan.kind === 'inversion' && row.plan.buys?.length ? investView(userId, row.plan) : null)));
    res.json({
      plans: withForecast.map((row, index) => {
        const plan = hideReceipts(row.plan, userId);
        return {
          plan,
          forecast: row.forecast,
          ...(row.plan.kind === 'gastos' ? { split: splitOf(row.plan) } : {}),
          ...(invests[index] ? { invest: invests[index] } : {}),
        };
      }),
    });
  }),
);

router.post(
  '/:id/probar',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (plan.kind === 'gastos') throw new HttpError(400, 'Un viaje no se prueba así.');
    const body = (req.body || {}) as Record<string, unknown>;
    const amount = asMoney(body.amount, 'El importe');
    const date = asDay(body.date, 'La fecha');
    const direction = body.direction === 'in' ? 'in' : 'out';
    const named = asText(typeof body.name === 'string' ? body.name : '', 'El nombre', 80, false);
    const forecast = await forecastForPlan(plan, userId, undefined, {
      trial: { amount, date, direction, name: named || (direction === 'in' ? 'Entrada de prueba' : 'Salida de prueba') },
    }) as { onDay?: number; monthClose?: number; estimatedDate: string | null };
    if (typeof forecast.onDay !== 'number' || typeof forecast.monthClose !== 'number') {
      throw new HttpError(400, 'Este plan no se puede probar.');
    }
    res.json({
      saved: false,
      date,
      direction,
      amount,
      onDay: forecast.onDay,
      monthClose: forecast.monthClose,
      estimatedDate: forecast.estimatedDate,
    });
  }),
);

router.get(
  '/due',
  asyncRoute(async (req, res) => {
    res.json({ prompts: await listDueFixed(owner(req as AuthRequest)) });
  }),
);

router.post(
  '/:id/settle',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const key = asText(body.key, 'El fijo', 120);
    const done = body.done === true;
    // B027 (cierre de la etapa 03): con clave y transacción; repetir tras perder la respuesta no lo apunta otra vez.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/settle`, req.body || {}), 200, async (session) => {
      const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId }).session(session);
      if (!plan) throw new HttpError(404, 'Ese plan no existe.');
      if (!plan.settled) plan.set('settled', []);
      if (plan.settled.some((item) => item.key === key)) throw new HttpError(400, 'Eso ya está confirmado.');
      const [kind, id, occurrence] = key.split(':');
      if (kind === 'expense') {
        const item = plan.plannedExpenses.find((row) => String(row._id) === id);
        if (!item) throw new HttpError(404, 'Ese fijo no está en el plan.');
        const amount = done ? asMoney(body.amount, 'El importe') : item.amount;
        if (done) item.amount = amount;
        item.paid = done;
        plan.settled.push({ key, done, amount: done ? amount : 0 });
      } else if (kind === 'savings') {
        const day = asDay(id, 'La fecha');
        const amount = done ? asMoney(body.amount, 'El importe') : 0;
        if (done) {
          const kept = plan.savingsAdjustments.filter((item) => item.date !== day);
          plan.savingsAdjustments.splice(0, plan.savingsAdjustments.length);
          for (const row of kept) plan.savingsAdjustments.push({ date: row.date, amount: row.amount, name: row.name || '' });
          plan.savingsAdjustments.push({ date: day, amount, name: '' });
          if (!(plan.savingsPaid || []).includes(day)) plan.savingsPaid.push(day);
          plan.savingsSkipped = (plan.savingsSkipped || []).filter((item) => item !== day);
        } else if (!(plan.savingsSkipped || []).includes(day)) {
          plan.savingsSkipped.push(day);
          plan.savingsPaid = (plan.savingsPaid || []).filter((item) => item !== day);
        }
        plan.settled.push({ key, done, amount });
      } else if (kind === 'recurring' || kind === 'interval') {
        const list = kind === 'recurring' ? plan.recurring : plan.intervals;
        const item = list.find((row) => String(row._id) === id);
        if (!item) throw new HttpError(404, 'Ese fijo no está en el plan.');
        asDay(occurrence, 'La fecha');
        const amount = done ? asMoney(body.amount, 'El importe') : 0;
        plan.settled.push({ key, done, amount });
      } else {
        throw new HttpError(400, 'No se reconoce ese fijo.');
      }
      await plan.save({ session });
      return { planId: String(plan._id) };
    });
    const plan = await Plan.findById(outcome.body.planId);
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!outcome.replayed) await Notification.deleteMany({ userId, quoteKey: `plan-due:${plan._id}:${key}` });
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    if (body.kind === 'gastos') {
      const user = await User.findById(userId).select('name timezone');
      const day = todayKey(user?.timezone || 'Europe/Madrid');
      // B027: crear un plan con clave; un reintento o un doble toque no crea dos.
      const created = await idempotentTransaction(userId, idempotencyOf(req, 'POST /api/plans', body), 201, async (session) => {
      const [fresh] = await Plan.create([{
        userId,
        name: asText(body.name, 'El nombre', 80),
        kind: 'gastos',
        joinCode: randomBytes(9).toString('base64url'),
        members: [{
          userId,
          name: (user?.name || 'Tú').slice(0, 80),
          color: PERSON_COLORS[0],
          contributed: asMoney(body.contributed ?? 0, 'Lo aportado', true),
        }],
        tripExpenses: [],
        openingBalance: 0,
        startDate: day,
        targetAmount: 0,
        targetDate: day,
        monthlySavings: 0,
        linkedAccountIds: [],
      }], { session });
      return { planId: String(fresh._id) };
      });
      const plan = await Plan.findById(created.body.planId);
      if (!plan) throw new HttpError(404, 'Ese plan no existe.');
      sendOutcome(res, { ...created, body: { plan, forecast: await forecastForPlan(plan, userId), split: splitOf(plan) } });
      return;
    }
    const data = await withBuys(userId, body, readPlan(body), null);
    const created = await idempotentTransaction(userId, idempotencyOf(req, 'POST /api/plans', body), 201, async (session) => {
      const [fresh] = await Plan.create([{ userId, ...data }], { session });
      return { planId: String(fresh._id) };
    });
    const plan = await Plan.findById(created.body.planId);
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!created.replayed) {
      await syncInvestPlan(plan);
      await remindDuePayments(userId);
    }
    sendOutcome(res, { ...created, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El plan');
    const existing = await Plan.findOne({ _id: id, userId });
    if (!existing) throw new HttpError(404, 'Ese plan no existe.');
    if (existing.kind === 'gastos') throw new HttpError(400, 'Este reparto se cambia desde sus gastos.');
    const body = (req.body || {}) as Record<string, unknown>;
    const plan = await Plan.findOneAndUpdate({ _id: id, userId }, await withBuys(userId, body, readPlan(body), existing.watch, existing.buys || []), {
      new: true,
    });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    await syncInvestPlan(plan);
    await remindDuePayments(userId);
    const forecast = await forecastForPlan(plan, userId);
    res.json({ plan, forecast });
  }),
);

router.post(
  '/:id/mark',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const key = asText(body.key, 'El gasto', 120);
    const paid = body.paid === true;
    const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    const [kind, id, date] = key.split(':');
    if (kind === 'expense' || kind === 'income') {
      const list = kind === 'expense' ? plan.plannedExpenses : plan.incomes;
      const item = list.find((row) => String(row._id) === id);
      if (!item) throw new HttpError(404, 'Ese apunte no está en el plan.');
      item.paid = paid;
      remember(plan, key, paid, item.amount);
    } else if (kind === 'savings') {
      const day = asDay(id, 'La fecha');
      const dates = new Set(plan.savingsPaid || []);
      if (paid) dates.add(day);
      else dates.delete(day);
      plan.savingsPaid = [...dates];
      const adjustment = (plan.savingsAdjustments || []).find((item) => item.date.slice(0, 10) === day);
      remember(plan, key, paid, adjustment?.amount || plan.monthlySavings);
    } else if (kind === 'recurring' || kind === 'interval') {
      const list = kind === 'recurring' ? plan.recurring : plan.intervals;
      const item = list.find((row) => String(row._id) === id);
      if (!item) throw new HttpError(404, 'Ese apunte no está en el plan.');
      const day = asDay(date, 'La fecha');
      const dates = new Set(item.paidDates || []);
      if (paid) dates.add(day);
      else dates.delete(day);
      item.paidDates = [...dates];
      remember(plan, key, paid, item.amount);
    } else {
      throw new HttpError(400, 'No se reconoce ese apunte.');
    }
    await plan.save();
    if (paid) await Notification.deleteMany({ userId, quoteKey: `plan-due:${plan._id}:${key}` });
    else await remindDuePayments(userId);
    const forecast = await forecastForPlan(plan, userId);
    res.json({ plan, forecast });
  }),
);

router.post(
  '/:id/entry',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const key = asText(body.key, 'El apunte', 120);
    const remove = body.remove === true;
    // B027 (cierre de la etapa 03): con clave y transacción; repetir tras perder la respuesta no lo apunta otra vez.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/entry`, req.body || {}), 200, async (session) => {
      const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId }).session(session);
      if (!plan) throw new HttpError(404, 'Ese plan no existe.');
      const [kind, id, occurrence] = key.split(':');
      if (kind === 'expense' || kind === 'income') {
        const list = kind === 'expense' ? plan.plannedExpenses : plan.incomes;
        const item = list.find((row) => String(row._id) === id);
        if (!item) throw new HttpError(404, 'Ese apunte no está en el plan.');
        if (remove) {
          list.pull(item._id);
        } else {
          item.name = asText(body.name, 'El nombre', 80);
          item.amount = asMoney(body.amount, 'El importe');
          item.date = asDay(body.date, 'La fecha');
          if (typeof body.image === 'string') item.image = asPicture(body.image);
        }
      } else if (kind === 'recurring') {
        const item = plan.recurring.find((row) => String(row._id) === id);
        if (!item) throw new HttpError(404, 'Ese apunte no está en el plan.');
        if (remove) {
          plan.recurring.pull(item._id);
        } else {
          item.name = asText(body.name, 'El nombre', 80);
          item.amount = asMoney(body.amount, 'El importe');
          const day = Math.round(asMoney(body.dayOfMonth ?? occurrence, 'El día'));
          if (day > 31) throw new HttpError(400, 'El día del mes no puede pasar de 31.');
          item.dayOfMonth = day;
        }
      } else if (kind === 'interval') {
        const item = plan.intervals.find((row) => String(row._id) === id);
        if (!item) throw new HttpError(404, 'Ese apunte no está en el plan.');
        if (remove) {
          plan.intervals.pull(item._id);
        } else {
          item.name = asText(body.name, 'El nombre', 80);
          item.amount = asMoney(body.amount, 'El importe');
          const weeks = Math.round(asMoney(body.everyWeeks, 'Las semanas'));
          if (weeks > 52) throw new HttpError(400, 'El intervalo no puede pasar de 52 semanas.');
          item.everyWeeks = weeks;
        }
      } else if (kind === 'savings') {
        const day = asDay(id, 'La fecha');
        const kept = plan.savingsAdjustments.filter((item) => item.date !== day);
        plan.savingsAdjustments.splice(0, plan.savingsAdjustments.length);
        for (const row of kept) plan.savingsAdjustments.push({ date: row.date, amount: row.amount, name: row.name || '' });
        if (remove) {
          if (!plan.savingsSkipped.includes(day)) plan.savingsSkipped.push(day);
          plan.savingsPaid = (plan.savingsPaid || []).filter((item) => item !== day);
        } else {
          const amount = asMoney(body.amount, 'El importe');
          const name = asText(body.name ?? '', 'El nombre', 80, false);
          plan.savingsAdjustments.push({ date: day, amount, name });
          plan.savingsSkipped = (plan.savingsSkipped || []).filter((item) => item !== day);
        }
      } else {
        throw new HttpError(400, 'No se reconoce ese apunte.');
      }
      await plan.save({ session });
      return { planId: String(plan._id) };
    });
    const plan = await Plan.findById(outcome.body.planId);
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.post(
  '/:id/fixed',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    // B027 (cierre de la etapa 03): con clave y transacción; repetir tras perder la respuesta no lo apunta otra vez.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/fixed`, req.body || {}), 201, async (session) => {
      const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId }).session(session);
      if (!plan) throw new HttpError(404, 'Ese plan no existe.');
      const name = asText(body.name, 'El nombre', 80);
      const amount = asMoney(body.amount, 'El importe');
      const direction = body.direction === 'in' ? 'in' : 'out';
      if (body.rhythm === 'weeks') {
        const weeks = Math.round(asMoney(body.everyWeeks, 'Las semanas'));
        if (weeks < 1 || weeks > 52) throw new HttpError(400, 'Las semanas tienen que estar entre 1 y 52.');
        plan.intervals.push({ name, amount, everyWeeks: weeks, startDate: asDay(body.startDate, 'La fecha'), direction });
      } else {
        const day = Math.round(asMoney(body.dayOfMonth, 'El día'));
        if (day < 1 || day > 31) throw new HttpError(400, 'El día del mes tiene que estar entre 1 y 31.');
        plan.recurring.push({ name, amount, dayOfMonth: day, direction });
      }
      await plan.save({ session });
      return { planId: String(plan._id) };
    });
    const plan = await Plan.findById(outcome.body.planId);
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!outcome.replayed) await remindDuePayments(userId);
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.post(
  '/:id/extra',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    // B027 (cierre de la etapa 03): con clave y transacción; repetir tras perder la respuesta no lo apunta otra vez.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/extra`, req.body || {}), 201, async (session) => {
      const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId }).session(session);
      if (!plan) throw new HttpError(404, 'Ese plan no existe.');
      const entry = {
        name: asText(body.name, 'El nombre', 80),
        amount: asMoney(body.amount, 'El importe'),
        date: asDay(body.date, 'La fecha'),
        paid: body.paid === true,
        image: asPicture(body.image),
      };
      if (body.direction === 'in') plan.incomes.push({ ...entry, status: 'confirmed', surprise: true });
      else plan.plannedExpenses.push({ ...entry, surprise: true });
      await plan.save({ session });
      return { planId: String(plan._id) };
    });
    const plan = await Plan.findById(outcome.body.planId);
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (!outcome.replayed) await remindDuePayments(userId);
    sendOutcome(res, { ...outcome, body: { plan, forecast: await forecastForPlan(plan, userId) } });
  }),
);

router.post(
  '/:id/pace-reset',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await Plan.findOne({ _id: asId(req.params.id, 'El plan'), userId });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    const ids = [
      ...plan.plannedExpenses.filter((item) => item.surprise).map((item) => String(item._id)),
      ...plan.incomes.filter((item) => item.surprise).map((item) => String(item._id)),
    ];
    plan.surpriseCleared = [...new Set([...(plan.surpriseCleared || []), ...ids])];
    await plan.save();
    const forecast = await forecastForPlan(plan, userId);
    res.json({ plan, forecast });
  }),
);

router.get(
  '/join/:code',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const code = String(req.params.code || '');
    if (!joinCodeOk(code)) throw new HttpError(400, 'Ese enlace no es válido.');
    const plan = await Plan.findOne({ joinCode: code, kind: 'gastos' });
    if (!plan) throw new HttpError(404, 'Ese reparto no está.');
    const people = plan.members.length;
    res.json({
      planId: String(plan._id),
      name: plan.name,
      people,
      joined: plan.members.some((item) => String(item.userId) === userId),
      full: people >= 10,
    });
  }),
);

router.post(
  '/join',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!joinCodeOk(code)) throw new HttpError(400, 'Ese enlace no es válido.');
    const plan = await Plan.findOne({ joinCode: code, kind: 'gastos' });
    if (!plan) throw new HttpError(404, 'Ese reparto no está.');
    if (plan.members.some((item) => String(item.userId) === userId)) {
      res.json({ planId: String(plan._id), joined: true });
      return;
    }
    if (plan.members.length >= 10) throw new HttpError(400, 'Ya sois 10, no cabe nadie más.');
    const user = await User.findById(userId).select('name');
    const used = new Set(plan.members.map((item) => item.color));
    const color = PERSON_COLORS.find((item) => !used.has(item)) || PERSON_COLORS[plan.members.length % PERSON_COLORS.length];
    plan.members.push({
      userId,
      name: (user?.name || 'Tú').slice(0, 80),
      color,
      contributed: asMoney(body.contributed ?? 0, 'Lo aportado', true),
    });
    await plan.save();
    res.status(201).json({ planId: String(plan._id), joined: true });
  }),
);

function memberId(plan: { members: { userId: unknown }[] }, value: unknown, field: string): string {
  const id = asId(value, field);
  if (!id || !plan.members.some((item) => String(item.userId) === id)) throw new HttpError(400, 'Esa persona no está en el reparto.');
  return id;
}

router.patch(
  '/:id/pot',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await loadTrip(userId, String(req.params.id));
    const body = (req.body || {}) as Record<string, unknown>;
    const target = body.userId ? memberId(plan, body.userId, 'La persona') : userId;
    if (target !== userId && String(plan.userId) !== userId) throw new HttpError(403, 'Solo puedes cambiar lo que has puesto tú.');
    const member = plan.members.find((item) => String(item.userId) === target);
    if (!member) throw new HttpError(404, 'Esa persona no está en el reparto.');
    assertOpen(plan);
    if (body.pocket === undefined && body.contributed === undefined) throw new HttpError(400, 'Falta el importe.');
    if (body.contributed !== undefined) member.contributed = asMoney(body.contributed ?? 0, 'Lo aportado', true);
    if (body.pocket !== undefined) member.pocket = asMoney(body.pocket ?? 0, 'Lo que llevas', true);
    await plan.save();
    res.json({ ok: true });
  }),
);

router.post(
  '/tique',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    // RF5/RF6 (3.F): el tique entero (una o varias líneas) y su justificante, en una transacción y una sola vez.
    const draft = readReceipt((req.body || {}) as Record<string, unknown>);
    const outcome = await saveReceiptOnce(userId, draft, idempotencyOf(req, 'POST /api/plans/tique', draft));
    const plans = await Plan.find({ userId, linkedAccountIds: draft.accountId, kind: { $ne: 'gastos' } }).select('name');
    sendOutcome(res, { ...outcome, body: { ...outcome.body, plans: plans.map((plan) => plan.name) } });
  }),
);

router.post(
  '/:id/gasto',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const body = (req.body || {}) as Record<string, unknown>;
    const user = await User.findById(userId).select('timezone');
    const planId = String(req.params.id);
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${planId}/gasto`, body), 201, async (session) => {
    const plan = await loadTrip(userId, planId, session);
    assertOpen(plan);
    const paidBy = memberId(plan, body.paidBy, 'Quién lo ha pagado');
    const payer = plan.members.find((item) => String(item.userId) === paidBy);
    const name = asText(body.name, 'El gasto', 80);
    const amount = asMoney(body.amount, 'El importe');
    const receipt = asReceipt(body.receipt);
    let charge: 'none' | 'pending' | 'done' = 'none';
    let chargeAccountId: string | null = null;
    let chargeMovementId = '';
    if (receipt) {
      if (paidBy === userId) {
        chargeAccountId = asId(body.accountId, 'El banco') as string;
        chargeMovementId = await chargeFull(session, userId, chargeAccountId, amount, name);
        charge = 'done';
      } else {
        charge = 'pending';
      }
    }
    const split = readSplit(plan, amount, body.split);
    plan.tripExpenses.push({
      name,
      amount,
      paidBy,
      paidByName: payer?.name || '',
      category: expenseKind(body.category),
      counts: countsInBudget(body.counts),
      splitAmong: split ? split.shares.map((share) => share.userId) : expenseAmong(plan, body.splitAmong),
      ...(split ? { splitMode: split.splitMode, shares: split.shares } : {}),
      date: todayKey(user?.timezone || 'Europe/Madrid'),
      receipt,
      charge,
      chargeAccountId,
      chargeMovementId,
    });
    await plan.save({ session });
    return { ok: true as const, charge, paidBy, name, amount, planId: String(plan._id) };
    });
    if (!outcome.replayed && outcome.body.charge === 'pending') {
      await tell(outcome.body.planId, [outcome.body.paidBy], 'Tique por aceptar', `${outcome.body.name}: ${moneyLabel(outcome.body.amount)}. Cuando entres, confirmas que es tuyo y se resta el 100% de tu banco.`);
    }
    if (outcome.body.charge === 'done') await recordSnapshot(userId);
    sendOutcome(res, { ...outcome, body: { ok: true } });
  }),
);

router.patch(
  '/:id/gasto/:expenseId',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const planId = String(req.params.id);
    const expenseId = String(req.params.expenseId || '');
    const body = (req.body || {}) as Record<string, unknown>;
    // B032 (cierre de etapa 03): si el gasto ya restó dinero de un banco, el gasto, su movimiento y el saldo de quien
    // pagó cambian juntos (una transacción, con clave). El reparto entre participantes sale de los gastos, así que se
    // recalcula solo. Solo se edita con el reparto abierto: lo liquidado (pagos confirmados) no se toca.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `PATCH /api/plans/${planId}/gasto/${expenseId}`, body), 200, async (session) => {
      const plan = await loadTrip(userId, planId, session);
      assertOpen(plan);
      const row = plan.tripExpenses.find((item) => String(item._id) === expenseId);
      if (!row) throw new HttpError(404, 'Ese gasto no está.');
      const name = asText(body.name, 'El gasto', 80);
      const amount = asMoney(body.amount, 'El importe');
      const paidBy = memberId(plan, body.paidBy, 'Quién lo ha pagado');
      const charged = row.get('charge') === 'done' && Boolean(row.get('chargeMovementId'));
      const moneyChanges = Math.abs(amount - row.amount) >= 0.005 || name !== row.name;
      if (charged && paidBy !== String(row.paidBy)) {
        throw new HttpError(400, 'Este tique ya se restó del banco de quien lo pagó. Para cambiar quién lo pagó, quítalo y vuelve a apuntarlo.', 'charged_payer_locked');
      }
      if (charged && moneyChanges && String(row.paidBy) !== userId) {
        throw new HttpError(403, 'Este tique ya se restó del banco de quien lo pagó: solo esa persona puede cambiar el importe o el nombre.', 'charged_owner_only');
      }
      if (charged && moneyChanges) {
        const movementId = String(row.get('chargeMovementId'));
        const move = await Movement.findOne({ _id: movementId, userId }).session(session);
        if (!move) throw new HttpError(409, 'El movimiento de este tique ya no está en tu banco. Quita el gasto y vuelve a apuntarlo.', 'charge_missing');
        await updateMovementInSession(session, userId, movementId, {
          type: 'expense',
          date: move.date,
          amount,
          currency: move.currency,
          category: move.category || '',
          description: name,
          accountId: String(move.accountId),
          applyToBalances: move.applyToBalances !== false,
        });
      }
      row.name = name;
      row.amount = amount;
      row.set('paidBy', paidBy);
      row.paidByName = plan.members.find((item) => String(item.userId) === paidBy)?.name || row.paidByName || '';
      row.set('category', expenseKind(body.category));
      row.set('counts', countsInBudget(body.counts));
      // 5.G: un reparto nuevo manda; sin él, los porcentajes se recalculan con el importe nuevo y los importes fijos
      // tienen que seguir sumando el gasto (si no, se pide rehacer el reparto: nunca se ajusta en silencio).
      const previousMode = row.get('splitMode') as string | undefined;
      const previous = (row.get('shares') || []) as { userId: unknown; amount: number; percent?: number }[];
      let split = readSplit(plan, amount, body.split);
      if (!split && body.split == null && previousMode === 'percent' && previous.length) {
        split = readSplit(plan, amount, { mode: 'percent', values: Object.fromEntries(previous.map((share) => [String(share.userId), share.percent ?? 0])) });
      } else if (!split && body.split == null && previousMode === 'amounts' && previous.length && toCents(previous.reduce((sum, share) => sum + share.amount, 0)) !== toCents(amount)) {
        throw new HttpError(400, 'El gasto se repartía por importes y ya no suman el total: rehaz el reparto.', 'split_mismatch');
      }
      if (split) {
        row.set('splitAmong', split.shares.map((share) => share.userId));
        row.set('splitMode', split.splitMode);
        row.set('shares', split.shares);
      } else if (body.split != null || !previousMode) {
        row.set('splitAmong', expenseAmong(plan, body.splitAmong));
        row.set('splitMode', undefined);
        row.set('shares', undefined);
      }
      await plan.save({ session });
      return { ok: true as const, charged: charged && moneyChanges };
    });
    if (!outcome.replayed && outcome.body.charged) await recordSnapshot(userId);
    sendOutcome(res, { ...outcome, body: { ok: true } });
  }),
);

router.delete(
  '/:id/gasto/:expenseId',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const planId = String(req.params.id);
    const expenseId = String(req.params.expenseId || '');
    // RF7 (3.G): devolver el dinero y quitar el gasto, juntos.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `DELETE /api/plans/${planId}/gasto/${expenseId}`, {}), 200, async (session) => {
      const plan = await loadTrip(userId, planId, session);
      assertOpen(plan);
      const row = plan.tripExpenses.find((item) => String(item._id) === expenseId);
      if (!row) throw new HttpError(404, 'Ese gasto no está.');
      const movementId = String(row.get('chargeMovementId') || '');
      if (row.get('charge') === 'done' && movementId) {
        if (String(row.paidBy) !== userId) throw new HttpError(400, 'Quien pagó el tique es quien puede quitarlo, para devolver el dinero a su banco.');
        try {
          await removeMovementInSession(session, userId, movementId);
        } catch (err) {
          if (!(err instanceof HttpError) || err.status !== 404) throw err;
        }
      }
      plan.tripExpenses.pull(row._id);
      await plan.save({ session });
      return { ok: true as const };
    });
    await recordSnapshot(userId);
    sendOutcome(res, outcome);
  }),
);

router.post(
  '/:id/gasto/:expenseId/aceptar',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const planId = String(req.params.id);
    const expenseId = String(req.params.expenseId || '');
    const accountId = asId((req.body || {}).accountId, 'El banco') as string;
    // RF7 (3.G): aceptar = cargo + estado en una transacción. Dos aceptaciones a la vez chocan; la segunda ve el
    // tique ya aplicado y se rechaza. Con clave, repetir tras perder la respuesta devuelve el mismo resultado.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${planId}/gasto/${expenseId}/aceptar`, { accountId }), 200, async (session) => {
      const plan = await loadTrip(userId, planId, session);
      assertOpen(plan);
      const row = plan.tripExpenses.find((item) => String(item._id) === expenseId);
      if (!row) throw new HttpError(404, 'Ese gasto no está.');
      if (String(row.paidBy) !== userId) throw new HttpError(403, 'Solo quien pagó el tique puede aceptarlo.');
      if (row.get('charge') !== 'pending') throw new HttpError(400, 'Este tique ya está aplicado.', 'already_applied');
      const movementId = await chargeFull(session, userId, accountId, row.amount, row.name);
      row.set('charge', 'done');
      row.set('chargeAccountId', accountId);
      row.set('chargeMovementId', movementId);
      await plan.save({ session });
      return { ok: true as const };
    });
    if (!outcome.replayed) await recordSnapshot(userId);
    sendOutcome(res, outcome);
  }),
);

async function leaveReparto(plan: Awaited<ReturnType<typeof loadTrip>>, userId: string) {
  if (tripPhase(plan) !== 'active') throw new HttpError(400, 'Este reparto está en liquidación. El creador puede reabrirlo si hay que corregir algo.');
  // 5.G: con partes por importes o porcentajes, salir cambiaría lo que deben los demás sin que nadie lo decida.
  if (plan.tripExpenses.some((expense) => ((expense.get('shares') || []) as { userId: unknown }[]).some((share) => String(share.userId) === userId))) {
    throw new HttpError(400, 'Tienes una parte asignada en gastos repartidos por importes o porcentajes. Cambia esos repartos antes de salir.', 'leave_has_shares');
  }
  const member = plan.members.find((item) => String(item.userId) === userId);
  const name = member?.name || 'Alguien';
  for (const expense of plan.tripExpenses) {
    if (String(expense.paidBy) === userId) expense.paidByName = name;
  }
  const staying = plan.members
    .filter((item) => String(item.userId) !== userId)
    .map((item) => ({ userId: item.userId, name: item.name, color: item.color, contributed: item.contributed || 0, pocket: item.pocket || 0 }));
  if (staying.length === 0) {
    await plan.deleteOne();
    return;
  }
  plan.members.splice(0, plan.members.length);
  for (const person of staying) plan.members.push(person);
  if (String(plan.userId) === userId) plan.set('userId', staying[0].userId);
  if (!plan.tripActivity) plan.set('tripActivity', []);
  plan.tripActivity.push({
    at: new Date(),
    title: `${name} se ha salido`,
    body: `Ya no está en «${plan.name}».`,
    kind: 'left',
    settlementId: null,
  });
  await plan.save();
  const people = await User.find({ _id: { $in: staying.map((item) => item.userId) } }).select('_id');
  if (people.length === 0) return;
  await Notification.insertMany(people.map((person) => ({
    userId: person._id,
    quoteKey: `reparto:${plan._id}`,
    title: `${name} se ha salido`,
    body: `Ya no está en «${plan.name}».`,
    direction: 'due',
    changePct: null,
  })));
}

router.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const id = asId(req.params.id, 'El plan');
    const plan = await Plan.findOne({ _id: id, $or: [{ userId }, { 'members.userId': userId }] });
    if (!plan) throw new HttpError(404, 'Ese plan no existe.');
    if (plan.kind === 'gastos') {
      await leaveReparto(plan, userId);
      res.json({ ok: true });
      return;
    }
    if (String(plan.userId) !== userId) throw new HttpError(404, 'Ese plan no existe.');
    await releasePlanCash(userId, String(plan._id));
    await Notification.deleteMany({ userId, quoteKey: { $regex: `^plan-inv:${plan._id}:` } });
    await plan.deleteOne();
    res.json({ ok: true });
  }),
);

function hideReceipts(plan: { userId?: unknown; toObject: () => Record<string, unknown> }, viewerId: string) {
  const raw = plan.toObject();
  const owner = String(plan.userId) === viewerId;
  if (!owner) {
    delete raw.joinCode;
    delete raw.linkedAccountIds;
    delete raw.cashMoves;
    delete raw.manualRealBalance;
  }
  const expenses = raw.tripExpenses;
  if (!Array.isArray(expenses)) return raw;
  return {
    ...raw,
    tripExpenses: expenses.map((expense) => {
      const row = expense as { charge?: string; paidBy?: unknown; receipt?: string; chargeAccountId?: unknown; chargeMovementId?: string };
      const forViewer = row.charge === 'pending' && String(row.paidBy) === viewerId;
      // 5.G (privacidad): el banco y el movimiento del cargo solo los ve quien pagó.
      const own = String(row.paidBy) === viewerId;
      return { ...row, receipt: forViewer ? row.receipt || '' : '', chargeAccountId: own ? row.chargeAccountId ?? null : null, chargeMovementId: own ? row.chargeMovementId || '' : '' };
    }),
  };
}

/**
 * Resta el 100% del tique del banco de quien lo pagó (regla de siempre), dentro de la transacción del llamante:
 * RF7 (3.G): el cargo y el gasto del reparto se guardan juntos o no se guarda ninguno.
 */
async function chargeFull(session: mongoose.ClientSession, userId: string, accountId: string, amount: number, name: string): Promise<string> {
  const account = await Account.findOne({ _id: accountId, userId }).session(session);
  if (!account) throw new HttpError(404, 'Ese banco no está.');
  if (account.archived) throw new HttpError(400, 'Ese banco está archivado.');
  if (account.currency !== 'EUR') throw new HttpError(400, 'El tique se resta de una cuenta en euros.');
  const user = await User.findById(userId).select('timezone');
  const saved = await insertMovement(session, userId, {
    type: 'expense',
    date: todayKey(user?.timezone || 'Europe/Madrid'),
    amount,
    currency: 'EUR',
    category: '',
    description: name,
    accountId,
    applyToBalances: true,
    confirmDuplicate: true,
  });
  return saved.id;
}

function remember(plan: { settled?: { key: string; done: boolean; amount?: number }[] | null; set: (path: string, value: unknown) => void }, key: string, done: boolean, amount: number) {
  if (!plan.settled) plan.set('settled', []);
  const list = plan.settled;
  if (!list) return;
  const row = list.find((item) => item.key === key);
  if (row) {
    row.done = done;
    row.amount = done ? amount : 0;
    return;
  }
  list.push({ key, done, amount: done ? amount : 0 });
}

function moneyLabel(amount: number): string {
  return amountFormat({ style: 'currency', currency: 'EUR' }).format(amount);
}

function memberName(plan: { members: { userId: unknown; name: string }[] }, id: string): string {
  return plan.members.find((item) => String(item.userId) === id)?.name || 'Alguien';
}

async function tell(planId: string, userIds: string[], title: string, body: string) {
  const unique = [...new Set(userIds.map(String))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
  if (unique.length === 0) return;
  const people = await User.find({ _id: { $in: unique } }).select('_id');
  if (people.length === 0) return;
  await Notification.insertMany(people.map((person) => ({
    userId: person._id,
    quoteKey: `reparto:${planId}`,
    title,
    body,
    direction: 'due',
    changePct: null,
  })));
}

function logActivity(plan: Awaited<ReturnType<typeof loadTrip>>, title: string, body: string, kind: string, settlementId: unknown = null) {
  plan.tripActivity.push({ at: new Date(), title, body, kind, settlementId });
}

router.post(
  '/:id/cerrar',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await loadTrip(userId, String(req.params.id));
    if (String(plan.userId) !== userId) throw new HttpError(403, 'Solo quien creó el reparto puede finalizarlo.');
    if (tripPhase(plan) !== 'active') throw new HttpError(400, 'Este reparto ya está cerrado.');
    const fresh = splitOf(plan);
    const kept = plan.settlements.filter((row) => row.status === 'confirmed');
    plan.settlements.splice(0, plan.settlements.length, ...kept);
    const now = new Date();
    for (const row of fresh.transfers) {
      plan.settlements.push({
        fromId: row.fromId,
        toId: row.toId,
        amount: row.amount,
        status: 'pending',
        openedAt: now,
        statusAt: now,
        paymentReportedAt: null,
        confirmedAt: null,
        reminded24: false,
        reminded72: false,
        events: [{ at: now, userId, action: 'created', note: 'Se ha generado el pago.' }],
      });
    }
    const pending = plan.settlements.filter((row) => row.status !== 'confirmed').length;
    plan.tripStatus = pending === 0 ? 'done' : 'settling';
    plan.tripClosedAt = now;
    const actor = memberName(plan, userId);
    const body = pending === 0 ? 'Nadie tiene que pagar nada. El reparto queda cerrado.' : pending === 1 ? 'Hay un pago pendiente.' : `Hay ${pending} pagos pendientes.`;
    logActivity(plan, `${actor} ha finalizado el plan`, body, 'finished');
    await plan.save();
    await tell(String(plan._id), plan.members.map((item) => String(item.userId)).filter((id) => id !== userId), `${actor} ha finalizado «${plan.name}»`, body);
    res.json({ ok: true, status: plan.tripStatus });
  }),
);

router.post(
  '/:id/reabrir',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await loadTrip(userId, String(req.params.id));
    if (String(plan.userId) !== userId) throw new HttpError(403, 'Solo quien creó el reparto puede reabrirlo.');
    if (tripPhase(plan) === 'active') throw new HttpError(400, 'Este reparto ya está abierto.');
    const kept = plan.settlements.filter((row) => row.status === 'confirmed');
    const dropped = plan.settlements.length - kept.length;
    plan.settlements.splice(0, plan.settlements.length, ...kept);
    plan.tripStatus = 'active';
    const actor = memberName(plan, userId);
    const body = dropped > 0
      ? 'Los pagos a medias se anulan. Las deudas se vuelven a calcular.'
      : 'Se pueden corregir los gastos. Las deudas se vuelven a calcular.';
    logActivity(plan, `${actor} ha reabierto el plan`, body, 'reopened');
    await plan.save();
    await tell(String(plan._id), plan.members.map((item) => String(item.userId)).filter((id) => id !== userId), `${actor} ha reabierto «${plan.name}»`, body);
    res.json({ ok: true });
  }),
);

function loadSettlement(plan: Awaited<ReturnType<typeof loadTrip>>, id: string) {
  const row = plan.settlements.find((item) => String(item._id) === id);
  if (!row) throw new HttpError(404, 'Esa liquidación no está.');
  return row;
}

router.post(
  '/:id/liquidacion/:sid/pagado',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    // B027: el paso de la liquidación con clave y transacción; el aviso solo sale una vez, tras confirmar.
    // 5.G: `amount` opcional = pago parcial. Lo pagado se separa en su propia liquidación (a confirmar) y el resto
    // sigue pendiente; el total no cambia, así que nada se puede cobrar dos veces.
    const partialRaw = ((req.body || {}) as Record<string, unknown>).amount;
    const partial = partialRaw == null || partialRaw === '' ? null : asMoney(partialRaw, 'Lo pagado');
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/liquidacion/${String(req.params.sid)}/pagado`, partial == null ? {} : { amount: partial }), 200, async (session) => {
      const plan = await loadTrip(userId, String(req.params.id), session);
      if (tripPhase(plan) !== 'settling') throw new HttpError(400, 'El reparto no está en liquidación.');
      let row = loadSettlement(plan, String(req.params.sid || ''));
      if (String(row.fromId) !== userId) throw new HttpError(403, 'Solo quien tiene que pagar puede indicarlo.');
      if (row.status !== 'pending' && row.status !== 'disputed') throw new HttpError(400, 'Este pago no se puede marcar ahora.');
      const now = new Date();
      if (partial != null && toCents(partial) !== toCents(row.amount)) {
        const split = partialPayment(toCents(row.amount), toCents(partial));
        if (!split.ok) throw new HttpError(400, split.error, 'invalid_partial');
        row.amount = split.remaining / 100;
        row.status = 'pending';
        row.statusAt = now;
        row.events.push({ at: now, userId, action: 'created', note: `Queda pendiente tras un pago parcial de ${moneyLabel(split.reported / 100)}.` });
        plan.settlements.push({
          fromId: row.fromId,
          toId: row.toId,
          amount: split.reported / 100,
          status: 'pending',
          openedAt: now,
          statusAt: now,
          paymentReportedAt: null,
          confirmedAt: null,
          reminded24: false,
          reminded72: false,
          events: [{ at: now, userId, action: 'created', note: 'Pago parcial.' }],
        });
        row = plan.settlements[plan.settlements.length - 1];
      }
      row.status = 'awaiting_confirmation';
      row.paymentReportedAt = now;
      row.statusAt = now;
      row.reminded24 = false;
      row.reminded72 = false;
      row.events.push({ at: now, userId, action: 'reported', note: 'Ha indicado que ya ha pagado.' });
      const actor = memberName(plan, userId);
      const receiver = memberName(plan, String(row.toId));
      const amount = moneyLabel(row.amount);
      logActivity(plan, `${actor} indica que ha pagado`, `${amount} a ${receiver}.`, 'reported', row._id);
      await plan.save({ session });
      return { ok: true as const, planId: String(plan._id), planName: plan.name, toId: String(row.toId), actor, receiver, amount };
    });
    if (!outcome.replayed) {
      const { planId, planName, toId, actor, amount } = outcome.body;
      await tell(planId, [toId], `${actor} indica que te ha pagado ${amount}`, `En «${planName}». ¿Has recibido el dinero?`);
    }
    sendOutcome(res, { ...outcome, body: { ok: true } });
  }),
);

router.post(
  '/:id/liquidacion/:sid/recibido',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    // B027: el paso de la liquidación con clave y transacción; el aviso solo sale una vez, tras confirmar.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/liquidacion/${String(req.params.sid)}/recibido`, {}), 200, async (session) => {
      const plan = await loadTrip(userId, String(req.params.id), session);
      if (tripPhase(plan) !== 'settling') throw new HttpError(400, 'El reparto no está en liquidación.');
      const row = loadSettlement(plan, String(req.params.sid || ''));
      if (String(row.toId) !== userId) throw new HttpError(403, 'Solo quien tiene que recibir puede confirmarlo.');
      if (String(row.fromId) === userId) throw new HttpError(403, 'No puedes confirmar un pago que te haces a ti.');
      if (row.status !== 'awaiting_confirmation') throw new HttpError(400, 'Todavía no hay un pago que confirmar.');
      const now = new Date();
      row.status = 'confirmed';
      row.confirmedAt = now;
      row.statusAt = now;
      row.reminded24 = false;
      row.reminded72 = false;
      row.events.push({ at: now, userId, action: 'confirmed', note: 'Ha confirmado que le ha llegado.' });
      const actor = memberName(plan, userId);
      const payer = memberName(plan, String(row.fromId));
      const amount = moneyLabel(row.amount);
      const closed = plan.settlements.every((item) => item.status === 'confirmed');
      if (closed) plan.tripStatus = 'done';
      logActivity(plan, `${actor} ha confirmado el pago`, `${payer} le ha pagado ${amount}.${closed ? ' El reparto está cerrado.' : ''}`, 'confirmed', row._id);
      await plan.save({ session });
      return { ok: true as const, planId: String(plan._id), planName: plan.name, fromId: String(row.fromId), rest: closed ? plan.members.map((item) => String(item.userId)).filter((id) => id !== userId && id !== String(row.fromId)) : [], actor, amount, closed, status: plan.tripStatus };
    });
    if (!outcome.replayed) {
      const { planId, planName, fromId, rest, actor, amount, closed } = outcome.body;
      await tell(planId, [fromId], `${actor} ha confirmado el pago`, closed ? `${amount} recibidos. El reparto está cerrado.` : `${amount} recibidos.`);
      if (closed) await tell(planId, rest, `«${planName}» está cerrado`, 'Todos los pagos están confirmados.');
    }
    sendOutcome(res, { ...outcome, body: { ok: true, status: outcome.body.status } });
  }),
);

router.post(
  '/:id/liquidacion/:sid/no-recibido',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    // B027: el paso de la liquidación con clave y transacción; el aviso solo sale una vez, tras confirmar.
    const outcome = await idempotentTransaction(userId, idempotencyOf(req, `POST /api/plans/${String(req.params.id)}/liquidacion/${String(req.params.sid)}/no-recibido`, {}), 200, async (session) => {
      const plan = await loadTrip(userId, String(req.params.id), session);
      if (tripPhase(plan) !== 'settling') throw new HttpError(400, 'El reparto no está en liquidación.');
      const row = loadSettlement(plan, String(req.params.sid || ''));
      if (String(row.toId) !== userId) throw new HttpError(403, 'Solo quien tiene que recibir puede rechazarlo.');
      if (String(row.fromId) === userId) throw new HttpError(403, 'No puedes confirmar un pago que te haces a ti.');
      if (row.status !== 'awaiting_confirmation') throw new HttpError(400, 'Todavía no hay un pago que confirmar.');
      const now = new Date();
      row.status = 'disputed';
      row.statusAt = now;
      row.reminded24 = false;
      row.reminded72 = false;
      row.events.push({ at: now, userId, action: 'disputed', note: 'Ha dicho que no le ha llegado.' });
      const actor = memberName(plan, userId);
      const amount = moneyLabel(row.amount);
      logActivity(plan, `${actor} no ha recibido el pago`, `${amount} siguen pendientes.`, 'disputed', row._id);
      await plan.save({ session });
      return { ok: true as const, planId: String(plan._id), planName: plan.name, fromId: String(row.fromId), actor, amount };
    });
    if (!outcome.replayed) {
      const { planId, planName, fromId, actor, amount } = outcome.body;
      await tell(planId, [fromId], `${actor} no ha recibido ${amount}`, `En «${planName}» el pago sigue abierto.`);
    }
    sendOutcome(res, { ...outcome, body: { ok: true } });
  }),
);

/**
 * 5.G (Together): vista del grupo para quien la pide. Solo miembros (loadTrip). Por persona: lo que pagó, su parte,
 * su saldo, lo liquidado y lo pendiente; presupuesto compartido (confirmado frente a pendiente); y una propuesta
 * informativa de pagos mínimos que conserva los saldos (no cambia nada). Nunca bancos, movimientos ni tiques de otros.
 */
router.get(
  '/:id/juntos',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await loadTrip(userId, String(req.params.id));
    const split = splitOf(plan);
    const settled = (plan.settlements || []);
    const byPerson = split.people.map((person) => {
      const out = settled.filter((row) => String(row.fromId) === person.id);
      const into = settled.filter((row) => String(row.toId) === person.id);
      const sumOf = (rows: { status: string; amount: number }[], status: string[]) => rows.filter((row) => status.includes(row.status)).reduce((acc, row) => acc + toCents(row.amount), 0) / 100;
      return {
        id: person.id,
        name: person.name,
        color: person.color,
        me: person.id === userId,
        paid: person.spent,
        contributed: person.contributed,
        share: person.share,
        net: person.net,
        paidOut: sumOf(out, ['confirmed']),
        received: sumOf(into, ['confirmed']),
        pendingOut: sumOf(out, ['pending', 'awaiting_confirmation', 'disputed']),
        pendingIn: sumOf(into, ['pending', 'awaiting_confirmation', 'disputed']),
      };
    });
    const nets = split.people.map((person) => ({ id: person.id, net: toCents(person.net) }));
    const proposal = simplifyDebts(nets);
    const open = settled.filter((row) => row.status !== 'confirmed').length;
    const context = (plan.get('sharedContext') as SharedContext | undefined) || 'trip';
    res.json({
      id: String(plan._id),
      name: plan.name,
      context,
      contextLabel: CONTEXT_LABEL[context],
      status: tripPhase(plan),
      creator: String(plan.userId) === userId,
      people: byPerson,
      totalSpent: split.totalSpent,
      proposal: {
        transfers: proposal.map((row) => ({ ...row, amount: row.amount / 100, from: memberName(plan, row.fromId), to: memberName(plan, row.toId) })),
        preservesNets: preservesNets(nets, proposal),
        currentOpen: open,
        informative: true,
      },
      budget: sharedBudget(
        ((plan.get('sharedBudgets') || []) as { category: string; amount: number }[]).map((item) => ({ category: item.category, amount: item.amount })),
        plan.tripExpenses.map((expense) => ({ category: expense.category || 'Otro', amount: expense.amount, pending: expense.get('charge') === 'pending', counts: countsInBudget(expense.counts) })),
      ).map((row) => ({ ...row, budget: row.budget == null ? null : row.budget / 100, confirmed: row.confirmed / 100, pending: row.pending / 100, left: row.left == null ? null : row.left / 100 })),
    });
  }),
);

/** 5.G: contexto del grupo y presupuestos por categoría. Solo quien lo creó. Fijar valores: repetir no duplica. */
router.patch(
  '/:id/juntos',
  asyncRoute(async (req, res) => {
    const userId = owner(req as AuthRequest);
    const plan = await loadTrip(userId, String(req.params.id));
    if (String(plan.userId) !== userId) throw new HttpError(403, 'Solo quien creó el grupo puede cambiarlo.');
    const body = (req.body || {}) as Record<string, unknown>;
    if (body.context != null) {
      if (!SHARED_CONTEXTS.includes(body.context as SharedContext)) throw new HttpError(400, 'Ese tipo de grupo no existe.', 'invalid_context');
      plan.set('sharedContext', body.context);
    }
    if (body.budgets != null) {
      if (!Array.isArray(body.budgets) || body.budgets.length > 20) throw new HttpError(400, 'Los presupuestos no son válidos.');
      const seen = new Set<string>();
      const budgets = body.budgets.map((item) => {
        const value = (item || {}) as Record<string, unknown>;
        const category = expenseKind(value.category) || 'Otro';
        if (seen.has(category)) throw new HttpError(400, `La categoría ${category} está repetida.`);
        seen.add(category);
        return { category, amount: asMoney(value.amount, 'El presupuesto') };
      });
      plan.set('sharedBudgets', budgets);
    }
    await plan.save();
    res.json({ ok: true });
  }),
);

export default router;
