/**
 * MACROFASE 04 (B) — Contexto financiero sintético para pruebas (sin base de datos). Cifras inventadas para test,
 * coherentes entre sí; nunca se usan fuera de las pruebas ni del modo demostración sin datos.
 */
import { contextItem } from '../../domain/context-index.js';
import type { FinanceSource, FinancialContext, LoadOptions } from './types.js';

const ok = { complete: true, missing: [] as string[] };
const fig = (eur: number | null, origin: string[] = ['ledger'], extra: Record<string, unknown> = {}) => ({ eur, coverage: eur == null ? { complete: false, missing: ['Sin dato'] } : ok, origin, ...extra });

export interface FixtureOptions {
  asOf?: string;
  month?: string;
  netNull?: boolean;
  positionName?: string;
  availableCash?: number;
}

export function fixtureContext(options: FixtureOptions = {}): FinancialContext {
  const asOf = options.asOf ?? '2026-12-02';
  const month = options.month ?? asOf.slice(0, 7);
  const available = options.availableCash ?? 8200.5;
  const net = options.netNull ? null : 61234.56;
  const ctx = {
    meta: { scope: 'financial-context', asOf, currency: 'EUR' },
    wealth: {
      view: {
        asOf,
        net: fig(net, ['ledger', 'market', 'manual'], { estimate: true }),
        assets: fig(141234.56, ['ledger', 'market', 'manual']),
        liabilities: fig(80000),
        financial: fig(41234.56, ['ledger', 'market']),
        nonFinancial: fig(100000, ['manual']),
        liquidity: { available: fig(available), reserved: fig(5000), marketable: fig(28034.06, ['market']), illiquid: fig(100000, ['manual']) },
        largest: { label: 'Vivienda', share: 0.708 },
        byClass: { denominator: 'assets', total: 141234.56, slices: [{ key: 'home', label: 'Vivienda', eur: 100000, share: 0.708 }, { key: 'investments', label: 'Inversiones', eur: 28034.06, share: 0.1985 }] },
        liabilitiesByKind: { denominator: 'liabilities', total: 80000, slices: [{ key: 'mortgage', label: 'Hipoteca', eur: 80000, share: 1 }] },
        financed: [{ assetId: 'h1', name: 'Piso', valueEur: 100000, debtEur: 80000, netEur: 20000, financed: 0.8, liabilityIds: ['m1'] }],
        coverage: ok,
      },
    },
    investments: {
      totals: { valueEur: 28034.06, valueComplete: true, unrealizedEur: 3034.06, unrealizedPct: 0.12136, realizedEur: 410.2, dividendsEur: 182.4, interestEur: 0, rewardsEur: 0, withholdingEur: 34.66, totalEur: 3626.66 },
      positions: [
        { id: 'p1', name: options.positionName ?? 'Fondo indexado mundial', accountId: 'a1', assetClass: 'etf', currency: 'EUR', quantity: 100, valueEur: 18000, costEur: 15500, unrealizedPct: 0.16129 },
        { id: 'p2', name: 'Acción Ejemplo SA', accountId: 'a1', assetClass: 'stock', currency: 'USD', quantity: 20, valueEur: 7034.06, costEur: 7000, unrealizedPct: 0.00486 },
        { id: 'p3', name: 'Bitcoin', accountId: 'a2', assetClass: 'crypto', currency: 'EUR', quantity: 0.05, valueEur: 3000, costEur: 2500, unrealizedPct: 0.2 },
        { id: 'p4', name: 'Vendida', accountId: 'a1', assetClass: 'stock', currency: 'EUR', quantity: 0, valueEur: 0, costEur: 0, unrealizedPct: null },
      ],
      exposure: {
        byClass: { total: 28034.06, unknown: 0, rows: [{ key: 'etf', label: 'ETF y fondos', eur: 18000, share: 0.6421 }, { key: 'stock', label: 'Acciones', eur: 7034.06, share: 0.2509 }, { key: 'crypto', label: 'Cripto', eur: 3000, share: 0.107 }] },
        byCurrency: { total: 28034.06, unknown: 0, rows: [{ key: 'EUR', label: 'EUR', eur: 21000, share: 0.7491 }, { key: 'USD', label: 'USD', eur: 7034.06, share: 0.2509 }] },
        concentration: { top1: 0.6421, top5: 1, count: 3 },
        unknown: ['Sector', 'Región', 'Emisor'],
      },
    },
    month: {
      summary: {
        month, complete: false, income: 2850, investmentIncome: 18.2, spending: 1640.35, refunds: 25, savings: 1209.65, savingsRate: 0.42444, unknown: 0,
        byCategory: [{ key: 'vivienda', label: 'Vivienda', eur: 700, share: 0.4267, count: 1 }, { key: 'restaurantes', label: 'Restaurantes', eur: 312.4, share: 0.1904, count: 9 }, { key: 'supermercado', label: 'Supermercado', eur: 298.75, share: 0.1821, count: 7 }],
        incomeByCategory: [{ key: 'nomina', label: 'Nómina', eur: 2850, share: 1, count: 1 }],
      },
      comparison: { basis: 'same-days', spendingDelta: 140.35, incomeDelta: 0, savingsDelta: -140.35, previous: { from: '', to: '', income: 2850, spending: 1500, savings: 1350 } },
      budgets: [{ id: 'b1', category: 'Restaurantes', amount: 250, spent: 312.4, remaining: -62.4, used: 1.2496, over: true, overBy: 62.4 }, { id: 'b2', category: 'Supermercado', amount: 400, spent: 298.75, remaining: 101.25, used: 0.7469, over: false, overBy: 0 }],
      coverage: ok,
    },
    commitments: {
      from: asOf, to: '2027-03-05', expectedOut: 1450, expectedIn: 2850,
      events: [
        { date: '2026-12-05', name: 'Seguro hogar', amount: 250, direction: 'out', status: 'expected', source: 'fixed' },
        { date: '2026-12-10', name: 'Hipoteca', amount: 600, direction: 'out', status: 'expected', source: 'fixed' },
        { date: '2026-12-28', name: 'Nómina', amount: 2850, direction: 'in', status: 'expected', source: 'income' },
        { date: '2027-02-01', name: 'Aportación · Coche', amount: 600, direction: 'out', status: 'expected', source: 'goal' },
        { date: '2027-03-01', name: 'Fecha objetivo · Coche', amount: 12000, direction: 'in', status: 'expected', source: 'goal-target' },
      ],
    },
    planning: {
      goals: [
        { id: 'g1', name: 'Coche', goalType: 'vehicle', status: 'active', targetAmount: 12000, targetDate: '2027-12-01', accumulated: 6000, monthlySavings: 600, shared: false, progress: { id: 'g1', accumulated: 6000, remaining: 6000, pct: 0.5, reached: false, overdue: false, monthsLeft: 12, requiredMonthly: 500, onPace: true, projected: { date: '2027-10-01', months: 10 }, state: 'on-track' } },
        { id: 'g2', name: 'Viaje grupo', goalType: 'travel', status: 'active', targetAmount: 3000, targetDate: '2027-06-01', accumulated: 900, monthlySavings: 0, shared: true, progress: { id: 'g2', accumulated: 900, remaining: 2100, pct: 0.3, reached: false, overdue: false, monthsLeft: 6, requiredMonthly: 350, onPace: false, projected: { date: null, months: null }, state: 'no-contribution' } },
      ],
      emergency: [{ id: 'g3', name: 'Colchón', linkedAccounts: 1, mode: 'months', essentialMonthly: 1400, monthsUsed: 6, target: 8400, current: 5000, coverageMonths: 3.6, gap: 3400, enoughData: true, note: '' }],
      capacity: { history: [], historicAverage: 1150, historicMinimum: 800, committedMonthly: 600, requiredMonthly: 850, fixedMonthly: 1100, availableCash: available, verdict: 'comfortable', note: '' },
      reserves: { rows: [], reservedTotal: 5000, unassigned: 3200.5, shared: [] },
    },
    tax: { year: Number(asOf.slice(0, 4)), dividends: 182.4, withheld: 34.66, withheldRows: 3, dividendRows: 4, reportOnDevice: true },
    documents: { applied: 2, undone: 0, failed: 0, rows: 140, lastAt: '2026-11-20T10:00:00.000Z' },
    shared: { groups: 1, net: 45.5, pendingOut: 0, pendingIn: 45.5 },
    coverage: ok,
    dependency: '',
    index: [] as unknown[],
  };
  const latest = '2026-11-30';
  ctx.index = [
    contextItem('wealth', { asOf, origin: ['ledger', 'market', 'manual'], coverage: net == null ? { complete: false, missing: ['Piso: sin valoración'] } : ok, basis: 'confirmed', latest, estimate: true, values: { net } }),
    contextItem('liabilities', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: { total: 80000 } }),
    contextItem('liquidity', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('investments', { asOf, origin: ['ledger', 'market'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('returns', { asOf, origin: ['ledger', 'market', 'derived'], coverage: ok, basis: 'confirmed', latest, estimate: true, values: {} }),
    contextItem('concentration', { asOf, origin: ['derived'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('income', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('expenses', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('budgets', { asOf, origin: ['ledger', 'plan'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('savings', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('goals', { asOf, origin: ['plan', 'ledger'], coverage: ok, basis: 'mixed', latest, values: {} }),
    contextItem('commitments', { asOf, origin: ['plan'], coverage: ok, basis: 'forecast', latest: asOf, values: {} }),
    contextItem('reserves', { asOf, origin: ['plan', 'ledger'], coverage: ok, basis: 'mixed', latest, values: {} }),
    contextItem('tax', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, unknowns: ['Ganancias y pérdidas (FIFO): el informe se calcula en el dispositivo'], values: {} }),
    contextItem('documents', { asOf, origin: ['ledger'], coverage: ok, basis: 'confirmed', latest, values: {} }),
    contextItem('shared', { asOf, origin: ['plan'], coverage: ok, basis: 'mixed', latest, shared: true, values: {} }),
  ];
  return ctx as unknown as FinancialContext;
}

/** Fuente de pruebas: datos por usuario; registra qué usuario y mes se cargaron. */
export class FixtureSource implements FinanceSource {
  calls: { userId: string; month: string | null }[] = [];
  private byUser: Record<string, FixtureOptions>;
  constructor(byUser: Record<string, FixtureOptions> = {}) {
    this.byUser = byUser;
  }
  async load(userId: string, options: LoadOptions = {}): Promise<FinancialContext> {
    this.calls.push({ userId, month: options.month ?? null });
    const known = this.byUser[userId];
    if (!known) throw new Error('usuario desconocido');
    return fixtureContext({ ...known, month: options.month ?? undefined });
  }
}
