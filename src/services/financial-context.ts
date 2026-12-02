/**
 * Bloque D — Contexto financiero del usuario para las etapas futuras (Balance Intelligence). No hay IA aquí ni un
 * endpoint genérico: es una función de servidor que reúne los contratos ya existentes (Wealth, Investments, Personal
 * Finance) con su fecha de referencia, moneda, cobertura, origen y lo que falta. Cada cifra conserva su contrato:
 * una ausencia sigue siendo null y una estimación sigue marcada como estimación. Siempre del usuario autenticado.
 *
 * MACROFASE 03 (F): se añaden planificación, documentos importados, posición propia en lo compartido y lo fiscal que
 * conoce el servidor, más un índice de 16 áreas con el mismo descriptor (alcance, fecha, moneda, origen, cobertura,
 * calidad, antigüedad, desconocidos y confirmado frente a previsto). Dependencia: AI Gateway Foundation antes de
 * cualquier asistente o modelo remoto (AI_DEPENDENCY); nada de esto sale del servidor.
 */
import mongoose from 'mongoose';
import type { ContractMeta, Coverage } from '../domain/contracts.js';
import { AI_DEPENDENCY, contextItem, type ContextItem } from '../domain/context-index.js';
import { roundMoney } from '../domain/finance.js';
import { netsAfterConfirmed, splitTrip } from '../domain/split.js';
import { Import } from '../models/Import.js';
import { Movement } from '../models/Movement.js';
import { Plan } from '../models/Plan.js';
import { investmentsContract } from './investments.js';
import { calendar, financeOverview } from './personal-finance.js';
import { planningOverview } from './planning.js';
import { userToday, wealthContract } from './wealth.js';

export interface FinancialContext {
  meta: ContractMeta;
  wealth: Awaited<ReturnType<typeof wealthContract>>;
  investments: Awaited<ReturnType<typeof investmentsContract>>;
  month: Awaited<ReturnType<typeof financeOverview>>;
  commitments: Awaited<ReturnType<typeof calendar>>;
  planning: Awaited<ReturnType<typeof planningOverview>>;
  /** Lo que el servidor sabe de lo fiscal; el informe completo (FIFO) se calcula en el dispositivo. */
  tax: { year: number; dividends: number; withheld: number; withheldRows: number; dividendRows: number; reportOnDevice: true };
  /** Documentos importados: solo metadatos de los lotes, nunca su contenido. */
  documents: { applied: number; undone: number; failed: number; rows: number; lastAt: string | null };
  /** Grupos compartidos: solo la posición propia (lo pagado, la parte y el saldo), nunca datos de otros. */
  shared: { groups: number; net: number; pendingOut: number; pendingIn: number };
  index: ContextItem[];
  dependency: string;
  /** Lo que falta en cualquiera de las partes, en una lista. */
  coverage: Coverage;
}

const cents = (value: number) => Math.round(value * 100);

async function taxKnown(userId: string, year: number) {
  const rows = await Movement.find({ userId, date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` }, $or: [{ flowKind: 'dividend' }, { type: 'reward', category: { $regex: /dividend/i } }, { type: 'income', category: { $regex: /dividend/i } }] })
    .select('amount currency eurPerUnit withholding')
    .lean();
  const eur = (amount: number, currency: string, rate?: number | null) => (currency === 'EUR' ? amount : rate && rate > 0 ? amount * rate : null);
  let dividends = 0;
  let withheld = 0;
  let withheldRows = 0;
  for (const row of rows) {
    const value = eur(Math.abs(row.amount), row.currency, row.eurPerUnit);
    if (value != null) dividends += value;
    if (row.withholding != null && row.withholding > 0) {
      const tax = eur(row.withholding, row.currency, row.eurPerUnit);
      if (tax != null) { withheld += tax; withheldRows += 1; }
    }
  }
  return { year, dividends: roundMoney(dividends), withheld: roundMoney(withheld), withheldRows, dividendRows: rows.length, reportOnDevice: true as const };
}

async function documentsOf(userId: string) {
  const docs = await Import.find({ userId }).select('status imported createdAt').sort({ createdAt: -1 }).limit(500).lean();
  return {
    applied: docs.filter((doc) => doc.status === 'applied').length,
    undone: docs.filter((doc) => doc.status === 'undone').length,
    failed: docs.filter((doc) => doc.status === 'failed').length,
    rows: docs.filter((doc) => doc.status === 'applied').reduce((sum, doc) => sum + (doc.imported || 0), 0),
    lastAt: docs[0]?.createdAt ? new Date(docs[0].createdAt as unknown as string).toISOString() : null,
  };
}

/** Posición propia en cada grupo, con el mismo reparto que la pantalla del grupo (splitTrip y pagos confirmados). */
async function sharedOf(userId: string) {
  const plans = await Plan.find({ kind: 'gastos', 'members.userId': new mongoose.Types.ObjectId(userId) }).select('members tripExpenses settlements').lean();
  let net = 0;
  let pendingOut = 0;
  let pendingIn = 0;
  for (const plan of plans) {
    const live = splitTrip(
      (plan.members || []).map((member) => ({ id: String(member.userId), name: member.name, color: member.color, contributed: member.contributed || 0 })),
      (plan.tripExpenses || []).map((expense) => {
        const shares = (expense as { shares?: { userId: unknown; amount: number }[] }).shares;
        return { paidBy: String(expense.paidBy), amount: expense.amount, splitAmong: (expense.splitAmong || []).map(String), shares: shares?.length ? shares.map((share) => ({ id: String(share.userId), amount: share.amount })) : undefined };
      }),
    );
    const settled = plan.settlements || [];
    const people = netsAfterConfirmed(live.people, settled.filter((row) => row.status === 'confirmed').map((row) => ({ fromId: String(row.fromId), toId: String(row.toId), amount: row.amount })));
    net += cents(people.find((person) => person.id === userId)?.net ?? 0);
    for (const row of settled) {
      if (row.status === 'confirmed') continue;
      if (String(row.fromId) === userId) pendingOut += cents(row.amount);
      if (String(row.toId) === userId) pendingIn += cents(row.amount);
    }
  }
  return { groups: plans.length, net: net / 100, pendingOut: pendingOut / 100, pendingIn: pendingIn / 100 };
}

export async function financialContext(userId: string, options: { includeExtras?: boolean; month?: string | null; horizonDays?: number } = {}): Promise<FinancialContext> {
  const today = await userToday(userId);
  const horizon = Math.min(93, Math.max(1, Math.round(options.horizonDays ?? 30)));
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + horizon * 86_400_000).toISOString().slice(0, 10);
  const [wealth, investments, month, commitments, planning, tax, documents, shared, last] = await Promise.all([
    wealthContract(userId, options.includeExtras === true),
    investmentsContract(userId),
    financeOverview(userId, options.month ?? null),
    calendar(userId, today, until),
    planningOverview(userId),
    taxKnown(userId, Number(today.slice(0, 4))),
    documentsOf(userId),
    sharedOf(userId),
    Movement.findOne({ userId }).sort({ date: -1 }).select('date').lean(),
  ]);
  const missing = [
    ...wealth.view.coverage.missing,
    ...(investments.totals.valueComplete ? [] : ['Inversiones: alguna posición sin valor actual']),
    ...(investments.totals.unrealizedEur == null ? ['Inversiones: alguna posición sin coste conocido'] : []),
    ...month.coverage.missing,
  ];
  const latest = last?.date || null;
  const view = wealth.view;
  const ok: Coverage = { complete: true, missing: [] };
  const totals = investments.totals;
  const index: ContextItem[] = [
    contextItem('wealth', { asOf: today, origin: view.net.origin, coverage: view.net.coverage, basis: 'confirmed', latest, estimate: view.net.estimate, values: { net: view.net.eur, assets: view.assets.eur } }),
    contextItem('liabilities', { asOf: today, origin: view.liabilities.origin, coverage: view.liabilities.coverage, basis: 'confirmed', latest, values: { total: view.liabilities.eur } }),
    contextItem('liquidity', { asOf: today, origin: view.financial.origin, coverage: view.financial.coverage, basis: 'confirmed', latest, values: Object.fromEntries(Object.entries(view.liquidity).map(([key, figure]) => [key, figure.eur])) }),
    contextItem('investments', { asOf: today, origin: ['ledger', 'market'], coverage: { complete: totals.valueComplete, missing: totals.valueComplete ? [] : ['Alguna posición sin valor actual'] }, basis: 'confirmed', latest, empty: investments.positions.length === 0, values: { positions: investments.positions.length, value: totals.valueEur } }),
    contextItem('returns', { asOf: today, origin: ['ledger', 'market', 'derived'], coverage: { complete: totals.unrealizedEur != null, missing: totals.unrealizedEur == null ? ['Alguna posición sin coste conocido'] : [] }, basis: 'confirmed', latest, estimate: true, empty: investments.positions.length === 0, values: { unrealized: totals.unrealizedEur, realized: totals.realizedEur, withholding: totals.withholdingEur } }),
    contextItem('concentration', { asOf: today, origin: ['derived'], coverage: ok, basis: 'confirmed', latest, empty: investments.positions.length === 0, values: { largestShare: view.largest?.share ?? null } }),
    contextItem('income', { asOf: today, origin: ['ledger'], coverage: month.coverage, basis: 'confirmed', latest, values: { month: month.summary.month, income: month.summary.income, investmentIncome: month.summary.investmentIncome } }),
    contextItem('expenses', { asOf: today, origin: ['ledger'], coverage: month.coverage, basis: 'confirmed', latest, values: { month: month.summary.month, spending: month.summary.spending, refunds: month.summary.refunds, unclassified: month.summary.unknown } }),
    contextItem('budgets', { asOf: today, origin: ['ledger', 'plan'], coverage: ok, basis: 'confirmed', latest, empty: month.budgets.length === 0, values: { budgets: month.budgets.length, over: month.budgets.filter((row) => row.over).length } }),
    contextItem('savings', { asOf: today, origin: ['ledger'], coverage: month.coverage, basis: 'confirmed', latest, values: { savings: month.summary.savings, rate: month.summary.savingsRate, capacity: planning.capacity.verdict } }),
    contextItem('goals', { asOf: today, origin: ['plan', 'ledger'], coverage: { complete: planning.goals.every((goal) => goal.accumulated != null), missing: planning.goals.filter((goal) => goal.accumulated == null).map((goal) => `${goal.name}: sin saldo real`) }, basis: 'mixed', latest, empty: planning.goals.length === 0, values: { goals: planning.goals.length, emergencyFunds: planning.emergency.length } }),
    contextItem('commitments', { asOf: today, origin: ['plan'], coverage: ok, basis: 'forecast', latest: today, values: { horizonDays: horizon, expectedOut: commitments.expectedOut, expectedIn: commitments.expectedIn } }),
    contextItem('reserves', { asOf: today, origin: ['plan', 'ledger'], coverage: { complete: planning.reserves.unassigned != null, missing: planning.reserves.unassigned == null ? ['Alguna cuenta reservada sin saldo conocido'] : [] }, basis: 'mixed', latest, values: { reserved: planning.reserves.reservedTotal, unassigned: planning.reserves.unassigned } }),
    contextItem('tax', { asOf: today, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, unknowns: ['Ganancias y pérdidas (FIFO): el informe se calcula en el dispositivo', ...(tax.dividendRows > tax.withheldRows ? ['Retención de algunos dividendos'] : [])], values: { year: tax.year, dividends: tax.dividends, withheld: tax.withheld } }),
    contextItem('documents', { asOf: today, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest: documents.lastAt, empty: documents.applied + documents.undone + documents.failed === 0, values: { applied: documents.applied, rows: documents.rows, failed: documents.failed } }),
    contextItem('shared', { asOf: today, origin: ['plan'], coverage: ok, basis: 'mixed', latest, shared: true, empty: shared.groups === 0, values: { groups: shared.groups, net: shared.net, pendingOut: shared.pendingOut, pendingIn: shared.pendingIn } }),
  ];
  return {
    meta: { scope: 'financial-context', asOf: today, currency: 'EUR' },
    wealth,
    investments,
    month,
    commitments,
    planning,
    tax,
    documents,
    shared,
    index,
    dependency: AI_DEPENDENCY,
    coverage: { complete: missing.length === 0, missing },
  };
}
