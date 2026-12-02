/**
 * Bloque E — Invariantes cruzadas: Wealth, Investments y Personal Finance usan las mismas definiciones. Cada caso aplica
 * la operación al libro (mismo cálculo que el servidor), valora el patrimonio y la clasifica para el mes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMovementToBooks, valuePortfolio, type AccountSnap, type Books, type HoldingSnap, type MovementDraft } from './finance.ts';
import { classifyMovement, isOrdinary } from './flows.ts';
import { monthSummary, type PfMove } from './personal-finance.ts';
import { computeWealth, type FinancialLine, type WealthItemSnap } from './wealth.ts';
import { portfolioMetrics, positionMetrics } from './investments.ts';

const bank: AccountSnap = { id: 'bank', name: 'Banco', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 10_000, eurPerUnit: null, updatedAt: null };
const savings: AccountSnap = { id: 'save', name: 'Ahorro', kind: 'bank', tracking: 'balance', currency: 'EUR', balance: 0, eurPerUnit: null, updatedAt: null };
const broker: AccountSnap = { id: 'broker', name: 'Bróker', kind: 'broker', tracking: 'positions', currency: 'EUR', balance: 2_000, eurPerUnit: null, updatedAt: null };
const etf: HoldingSnap = { id: 'etf', accountId: 'broker', name: 'ETF', assetClass: 'etf', currency: 'EUR', quantity: 0, unitMarketValue: 100, costBasis: 0, eurPerUnit: null, valuedAt: null, priceSource: 'market' };

function books(): Books {
  return { accounts: [{ ...bank }, { ...savings }, { ...broker }], holdings: [{ ...etf }] };
}

function apply(start: Books, draft: Partial<MovementDraft> & Pick<MovementDraft, 'type' | 'amount' | 'accountId'>): Books {
  const result = applyMovementToBooks(start, { applyToBalances: true, ...draft });
  assert.ok(!('error' in result), 'error' in result ? result.error : '');
  return (result as { books: Books }).books;
}

const net = (state: Books) => valuePortfolio(state.accounts, state.holdings).netWorth.eur;
const invest = new Set(['broker']);
function pf(type: string, amount: number, accountId: string, extra: Partial<PfMove> = {}, counter: string | null = null): PfMove {
  return {
    id: `${type}-${amount}`,
    type,
    date: '2026-11-10',
    eur: amount,
    category: extra.category || '',
    accountId,
    cls: classifyMovement({ type, category: extra.category, investAccount: invest.has(accountId), counterInvest: counter == null ? null : invest.has(counter) }),
    investDirection: type === 'transfer' && counter ? (invest.has(counter) && !invest.has(accountId) ? 1 : !invest.has(counter) && invest.has(accountId) ? -1 : 0) : 0,
    ...extra,
  };
}
const november = (moves: PfMove[]) => monthSummary(moves, '2026-11', '2026-12-02');

test('compra de acciones: baja el efectivo, sube la posición, no es gasto ni cambia el patrimonio', () => {
  const before = books();
  const after = apply(before, { type: 'buy', amount: 1_000, accountId: 'broker', holdingId: 'etf', quantity: 10 });
  assert.equal(after.accounts.find((a) => a.id === 'broker')!.balance, 1_000);
  assert.equal(after.holdings[0].quantity, 10);
  assert.equal(net(after), net(before));
  const month = november([pf('buy', 1_000, 'broker')]);
  assert.equal(month.spending, 0);
  assert.equal(month.income, 0);
  assert.equal(isOrdinary(classifyMovement({ type: 'buy', investAccount: true })), false);
  // Con una comisión aparte, el patrimonio baja exactamente la comisión.
  const fee = apply(after, { type: 'fee', amount: 3, accountId: 'broker' });
  assert.equal(net(fee), net(before) - 3);
});

test('traspaso interno: una cuenta baja, otra sube; ni ingreso, ni gasto, ni aportación', () => {
  const before = books();
  const after = apply(before, { type: 'transfer', amount: 500, accountId: 'bank', counterAccountId: 'save' });
  assert.equal(net(after), net(before));
  const month = november([pf('transfer', 500, 'bank', {}, 'save')]);
  assert.deepEqual([month.income, month.spending, month.invested, month.internal.count], [0, 0, 0, 1]);
});

test('aportar al bróker es invertir, no gastar; el patrimonio no cambia', () => {
  const before = books();
  const after = apply(before, { type: 'transfer', amount: 700, accountId: 'bank', counterAccountId: 'broker' });
  assert.equal(net(after), net(before));
  const month = november([pf('transfer', 700, 'bank', {}, 'broker')]);
  assert.deepEqual([month.spending, month.invested], [0, 700]);
});

test('corrección de saldo: cambia el saldo con traza; no es gasto, ingreso ni rendimiento', () => {
  const before = books();
  const after = apply(before, { type: 'adjustment', amount: 40, accountId: 'bank', direction: 'out' });
  assert.equal(net(after), net(before) - 40);
  const month = november([pf('adjustment', 40, 'bank')]);
  assert.deepEqual([month.spending, month.income, month.adjustments.count], [0, 0, 1]);
  assert.equal(classifyMovement({ type: 'adjustment', investAccount: true }), 'adjustment');
});

test('revalorización de un inmueble: cambia el patrimonio valorado, no el efectivo ni los ingresos', () => {
  const lines: FinancialLine[] = [{ key: 'cash:bank', label: 'Banco', location: 'Banco', eur: 10_000, currency: 'EUR', liquidity: 'available', cls: 'cash', financial: true, origin: 'ledger' }];
  const flat = (values: [number, string][]): WealthItemSnap => ({ id: 'flat', side: 'asset', kind: 'home', name: 'Piso', currency: 'EUR', eurPerUnit: null, counts: true, valuations: values.map(([value, date], index) => ({ id: `v${index}`, value, date, createdAt: `2026-01-0${index + 1}T00:00:00Z` })) });
  const before = computeWealth({ financial: lines, items: [flat([[200_000, '2026-01-01']])], today: '2026-11-30' });
  const after = computeWealth({ financial: lines, items: [flat([[200_000, '2026-01-01'], [215_000, '2026-11-20']])], today: '2026-11-30' });
  assert.equal((after.net.eur as number) - (before.net.eur as number), 15_000);
  assert.equal(after.liquidity.available.eur, before.liquidity.available.eur);
  assert.equal(november([]).income, 0);
});

test('dividendo: sube el efectivo, es rendimiento de inversión una sola vez y no es salario', () => {
  const before = books();
  const after = apply(before, { type: 'reward', amount: 25, accountId: 'broker' });
  assert.equal(net(after), net(before) + 25);
  const month = november([pf('reward', 25, 'broker', { category: 'Dividendo' })]);
  assert.deepEqual([month.income, month.investmentIncome], [0, 25]);
  // En Investments: con pieza cuenta en la posición; sin pieza, en el conjunto. Nunca en los dos.
  const position = positionMetrics({ id: 'etf', name: 'ETF', accountId: 'broker', assetClass: 'etf', currency: 'EUR', quantity: 0, valueEur: 0, costEur: 0 }, [{ id: 'r', type: 'reward', date: '2026-11-10', eur: 25, holdingId: 'etf', quantity: null, category: 'Dividendo' }], '2026-12-01');
  assert.equal(portfolioMetrics([position], [], [], '2026-12-01').dividendsEur, 25);
  const loose = positionMetrics({ id: 'etf', name: 'ETF', accountId: 'broker', assetClass: 'etf', currency: 'EUR', quantity: 0, valueEur: 0, costEur: 0 }, [], '2026-12-01');
  assert.equal(portfolioMetrics([loose], [], [{ date: '2026-11-10', eur: 25, kind: 'dividend' }], '2026-12-01').dividendsEur, 25);
});

test('amortización de principal: baja efectivo y deuda; no es gasto; los intereses sí', () => {
  const before = books();
  const after = apply(before, { type: 'expense', amount: 500, accountId: 'bank' });
  assert.equal(net(after), net(before) - 500);
  const month = november([pf('expense', 500, 'bank', { category: 'Amortización hipoteca' }), pf('expense', 120, 'bank', { category: 'Intereses hipoteca' })]);
  assert.deepEqual([month.spending, month.financing], [120, 500]);
  // Con la deuda actualizada (150.000 → 149.500), el patrimonio neto no cambia por el principal pagado.
  const lines = (eur: number): FinancialLine[] => [{ key: 'cash:bank', label: 'Banco', location: 'Banco', eur, currency: 'EUR', liquidity: 'available', cls: 'cash', financial: true, origin: 'ledger' }];
  const debt = (value: number): WealthItemSnap => ({ id: 'm', side: 'liability', kind: 'mortgage', name: 'Hipoteca', currency: 'EUR', eurPerUnit: null, counts: true, valuations: [{ id: 'v', value, date: '2026-11-01', createdAt: '2026-11-01T00:00:00Z' }] });
  const was = computeWealth({ financial: lines(10_000), items: [debt(150_000)], today: '2026-11-30' });
  const now = computeWealth({ financial: lines(9_500), items: [debt(149_500)], today: '2026-11-30' });
  assert.equal(now.net.eur, was.net.eur);
});
