/**
 * 5.B — Servicio de Investments. Bajo demanda (no corre en el arranque ni en segundo plano): lee cuentas, posiciones y
 * los movimientos de las cuentas de inversión del usuario, y devuelve métricas económicas con su cobertura.
 * No escribe nada ni cambia el informe fiscal.
 */
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { Snapshot } from '../models/Snapshot.js';
import { addDays, roundMoney, toEur, valuePortfolio } from '../domain/finance.js';
import type { ContractMeta } from '../domain/contracts.js';
import {
  concentration,
  incomeKind,
  maxDrawdown,
  portfolioMetrics,
  positionMetrics,
  twr,
  volatility,
  weights,
  type DatedFlow,
  type IncomeKind,
  type InvestMove,
  type PositionMetrics,
} from '../domain/investments.js';
import { snapAccount, snapHolding } from './ledger.js';
import { userToday } from './wealth.js';

const CLASS_LABEL: Record<string, string> = { stock: 'Acciones', etf: 'ETF y fondos', crypto: 'Criptomonedas', other: 'Otros' };

type AccountDoc = { _id: unknown; name: string; kind: string; tracking: string; currency: string };
type MoveDoc = {
  _id: unknown;
  type: string;
  date: string;
  amount: number;
  currency: string;
  eurPerUnit?: number | null;
  accountId: unknown;
  counterAccountId?: unknown;
  holdingId?: unknown;
  counterHoldingId?: unknown;
  quantity?: number | null;
  direction?: 'in' | 'out' | null;
  fee?: number | null;
  category?: string;
  withholding?: number | null;
  flowKind?: string | null;
  applyToBalances?: boolean;
  effects?: { costOfSold?: number | null; accountDeltas?: unknown[] } | null;
};

/** Cuenta de inversión: con posiciones, o de saldo que no es banco ni efectivo (bróker, exchange, monedero, otra). */
export function isInvestmentAccount(account: { kind: string; tracking: string }): boolean {
  return account.tracking === 'positions' || !(account.kind === 'bank' || account.kind === 'cash');
}

function eurOf(amount: number | null | undefined, doc: MoveDoc): number | null {
  if (amount == null || !Number.isFinite(amount)) return null;
  const converted = toEur(amount, doc.currency, doc.currency === 'EUR' ? null : doc.eurPerUnit ?? null);
  return converted.ok ? converted.eur : null;
}

async function loadScope(userId: string) {
  const accounts = (await Account.find({ userId, archived: { $ne: true } }).lean()) as (AccountDoc & Record<string, unknown>)[];
  const invest = accounts.filter(isInvestmentAccount);
  const investIds = invest.map((account) => account._id);
  const [holdingDocs, moves] = await Promise.all([
    Holding.find({ userId, accountId: { $in: investIds } }).lean(),
    Movement.find({ userId, $or: [{ accountId: { $in: investIds } }, { counterAccountId: { $in: investIds } }] })
      .select('type date amount currency eurPerUnit accountId counterAccountId holdingId counterHoldingId quantity direction fee category withholding flowKind applyToBalances effects')
      .lean(),
  ]);
  return { accounts, invest, holdingDocs, moves: moves as unknown as MoveDoc[] };
}

export async function investmentsContract(userId: string) {
  const today = await userToday(userId);
  const { accounts, invest, holdingDocs, moves } = await loadScope(userId);
  const investIdSet = new Set(invest.map((account) => String(account._id)));
  const accountName = new Map(accounts.map((account) => [String(account._id), account.name]));
  const positionsAccount = new Map(accounts.map((account) => [String(account._id), account.tracking === 'positions']));
  // En una cuenta de saldo el valor es el saldo (las piezas no se suman): allí no hay posiciones que medir.
  const holdings = holdingDocs.filter((holding) => holding.assetClass !== 'personal_good' && positionsAccount.get(String(holding.accountId)));
  const portfolio = valuePortfolio(accounts.map((account) => snapAccount(account as Parameters<typeof snapAccount>[0])), holdings.map(snapHolding));
  const lineValue = new Map(portfolio.lines.map((line) => [line.key, line.eur]));

  const investMoves: InvestMove[] = [];
  const standaloneFees: DatedFlow[] = [];
  const unlinkedIncome: { date: string; eur: number; kind: IncomeKind; withholdingEur?: number | null }[] = [];
  const contributions = { in: 0, out: 0, complete: true, corrections: 0 };
  for (const doc of moves) {
    if (doc.applyToBalances === false && doc.type !== 'sell' && doc.type !== 'buy' && doc.type !== 'reward') continue;
    const id = String(doc._id);
    const eur = eurOf(doc.amount, doc);
    const from = String(doc.accountId);
    const to = doc.counterAccountId ? String(doc.counterAccountId) : '';
    const fromIn = investIdSet.has(from);
    const toIn = to ? investIdSet.has(to) : false;
    const holdingId = doc.holdingId ? String(doc.holdingId) : null;
    if ((doc.type === 'buy' || doc.type === 'sell' || doc.type === 'adjustment') && holdingId) {
      investMoves.push({
        id,
        type: doc.type,
        date: doc.date,
        eur,
        holdingId,
        quantity: doc.quantity ?? null,
        direction: doc.direction ?? null,
        costOfSoldEur: doc.type === 'sell' ? eurOf(doc.effects?.costOfSold ?? null, doc) : undefined,
        feeEur: eurOf(doc.fee ?? null, doc),
      });
      continue;
    }
    if (doc.type === 'transfer' && holdingId) {
      investMoves.push({ id, type: 'transfer', date: doc.date, eur, holdingId, quantity: doc.quantity ?? null, direction: 'out' });
      if (doc.counterHoldingId) investMoves.push({ id: `${id}:in`, type: 'transfer', date: doc.date, eur, holdingId: String(doc.counterHoldingId), quantity: doc.quantity ?? null, direction: 'in' });
      continue;
    }
    if (doc.type === 'reward' && fromIn) {
      const withholdingEur = eurOf(doc.withholding ?? null, doc);
      // MACROFASE 03 (2.1): el significado explícito (dividendo o interés) manda sobre la categoría.
      const category = doc.flowKind === 'interest' ? 'Intereses' : doc.flowKind === 'dividend' ? 'Dividendo' : doc.category;
      if (holdingId) investMoves.push({ id, type: 'reward', date: doc.date, eur, holdingId, quantity: doc.quantity ?? null, category, withholdingEur });
      else if (eur != null) unlinkedIncome.push({ date: doc.date, eur, kind: incomeKind(category), withholdingEur });
      continue;
    }
    if (doc.type === 'fee' && fromIn) {
      if (eur != null) standaloneFees.push({ date: doc.date, amount: eur });
      continue;
    }
    // Capital aportado al conjunto: dinero que entra o sale de las cuentas de inversión desde fuera de ellas.
    let sign = 0;
    if (doc.type === 'deposit' || doc.type === 'income') sign = fromIn ? 1 : 0;
    else if (doc.type === 'withdrawal' || doc.type === 'expense') sign = fromIn ? -1 : 0;
    else if (doc.type === 'transfer') sign = fromIn && !toIn ? -1 : !fromIn && toIn ? 1 : 0;
    else if (doc.type === 'adjustment' && fromIn) contributions.corrections += 1;
    if (sign !== 0) {
      if (eur == null) contributions.complete = false;
      else if (sign > 0) contributions.in = roundMoney(contributions.in + eur);
      else contributions.out = roundMoney(contributions.out + eur);
    }
  }

  const positions: PositionMetrics[] = holdings.map((holding) => {
    const snap = snapHolding(holding);
    const cost = snap.costBasis == null ? null : toEur(snap.costBasis, snap.currency, snap.eurPerUnit);
    const value = lineValue.get(`h:${snap.id}`) ?? null;
    return positionMetrics(
      {
        id: snap.id,
        name: snap.name,
        accountId: String(holding.accountId),
        assetClass: snap.assetClass,
        currency: snap.currency,
        quantity: snap.quantity,
        valueEur: snap.quantity > 0 ? value : 0,
        costEur: snap.quantity > 0 ? (cost?.ok ? cost.eur : null) : 0,
      },
      investMoves,
      today,
    );
  });
  const set = portfolioMetrics(positions, standaloneFees, unlinkedIncome, today);
  const open = positions.filter((position) => position.quantity > 0);
  const byPosition = weights(open.map((position) => ({ key: position.id, label: position.name, eur: position.valueEur })));
  const byClass = weights(open.map((position) => ({ key: position.assetClass, label: CLASS_LABEL[position.assetClass] || position.assetClass, eur: position.valueEur })));
  const byCurrency = weights(open.map((position) => ({ key: position.currency, label: position.currency, eur: position.valueEur })));
  const byAccount = weights(open.map((position) => ({ key: position.accountId, label: accountName.get(position.accountId) || 'Cuenta', eur: position.valueEur })));
  // Cuentas de inversión de saldo (sin posiciones): su saldo es su valor; no se desglosa por activo.
  const balanceAccounts = invest
    .filter((account) => account.tracking !== 'positions')
    .map((account) => ({ id: String(account._id), name: account.name, eur: portfolio.lines.find((line) => line.key === `cash:${String(account._id)}`)?.eur ?? null }));
  return {
    meta: { scope: 'investments', asOf: today, currency: 'EUR' } as ContractMeta,
    basis: {
      cost: 'Coste medio del libro (no el FIFO de la renta)',
      fees: 'Las comisiones de compras y ventas ya están en su importe; solo restan las apuntadas aparte',
      result: 'Rentabilidad económica, no beneficio fiscal',
    },
    totals: set,
    contributions: { ...contributions, net: roundMoney(contributions.in - contributions.out) },
    positions: positions.map(({ flows: _flows, ...rest }) => rest),
    balanceAccounts,
    exposure: {
      byPosition,
      byClass,
      byCurrency,
      byAccount,
      concentration: concentration(byPosition.rows),
      unknown: ['Sector', 'Región', 'Emisor'],
    },
  };
}

/**
 * TWR del conjunto «Inversiones» del Resumen (las mismas fotos diarias: invertido + cripto). Flujos externos a ese
 * conjunto: compras (+) y ventas (−) en cuentas de posiciones (el efectivo de esas cuentas está fuera), cobros que salen
 * al efectivo (−), y en cuentas de inversión de saldo, dinero que entra o sale desde fuera (aportaciones, retiradas,
 * traspasos, correcciones). Piezas añadidas sin precio o importes sin cambio: hueco, no se adivinan.
 */
export async function investmentsAnalysis(userId: string, days: number) {
  const today = await userToday(userId);
  const from = addDays(today, -Math.min(730, Math.max(30, Math.round(days))));
  const { accounts, invest, moves } = await loadScope(userId);
  const scopeBalance = new Set(invest.filter((account) => account.tracking !== 'positions').map((account) => String(account._id)));
  const positionsIds = new Set(accounts.filter((account) => account.tracking === 'positions').map((account) => String(account._id)));
  const snapshots = await Snapshot.find({ userId, day: { $gte: from, $lte: today } }).sort({ day: 1 }).select('day investedEur cryptoEur complete').lean();
  const points = snapshots.map((row) => ({ date: row.day, value: row.complete ? roundMoney((row.investedEur || 0) + (row.cryptoEur || 0)) : null }));
  const flows: DatedFlow[] = [];
  const unknownDates: string[] = [];
  for (const doc of moves) {
    if (doc.date < from || doc.date > today || doc.applyToBalances === false) continue;
    const eur = eurOf(doc.amount, doc);
    const account = String(doc.accountId);
    const counter = doc.counterAccountId ? String(doc.counterAccountId) : '';
    const inPositions = positionsIds.has(account);
    const inBalance = scopeBalance.has(account);
    let amount: number | null = 0;
    if (inPositions) {
      if (doc.type === 'buy') amount = eur;
      else if (doc.type === 'sell') amount = eur == null ? null : -eur;
      else if (doc.type === 'reward') amount = (doc.effects?.accountDeltas?.length ?? 0) > 0 ? (eur == null ? null : -eur) : 0;
      else if (doc.type === 'adjustment' && doc.holdingId) amount = null;
      else if (doc.type === 'transfer' && doc.holdingId) amount = counter && (positionsIds.has(counter) || scopeBalance.has(counter)) ? 0 : null;
    } else if (inBalance) {
      if (doc.type === 'deposit' || doc.type === 'income') amount = eur;
      else if (doc.type === 'withdrawal' || doc.type === 'expense') amount = eur == null ? null : -eur;
      else if (doc.type === 'adjustment') amount = eur == null ? null : (doc.direction === 'out' ? -eur : eur);
      else if (doc.type === 'transfer') amount = counter && scopeBalance.has(counter) ? 0 : eur == null ? null : -eur;
    } else if (doc.type === 'transfer' && counter && scopeBalance.has(counter)) {
      amount = eur;
    }
    if (amount == null) unknownDates.push(doc.date);
    else if (amount !== 0) flows.push({ date: doc.date, amount });
  }
  const result = twr(points, flows, unknownDates);
  const step = Math.max(1, Math.ceil(result.index.length / 120));
  return {
    meta: { scope: 'investments.analysis', asOf: today, currency: 'EUR' } as ContractMeta,
    scope: 'Inversiones del Resumen (invertido + cripto), fotos diarias',
    convention: 'Datos diarios: el flujo de un día ocurre al cierre y la foto de ese día ya lo incluye',
    twr: { ...result, index: result.index.filter((_, position) => position % step === 0 || position === result.index.length - 1), subperiods: undefined },
    counts: {
      exact: result.subperiods.filter((row) => row.method === 'exact').length,
      estimate: result.subperiods.filter((row) => row.method === 'dietz').length,
      gaps: result.subperiods.filter((row) => row.method === 'gap').length,
      days: points.length,
    },
    volatility: volatility(result),
    maxDrawdown: maxDrawdown(result.index),
  };
}
