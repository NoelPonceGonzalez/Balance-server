import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeWealth, netWorthSeries, valuationOn, valuationProblem, type FinancialLine, type WealthItemSnap } from './wealth.ts';

const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
function item(partial: Partial<WealthItemSnap> & Pick<WealthItemSnap, 'id' | 'side' | 'kind' | 'name'>, values: [number, string][] = []): WealthItemSnap {
  return {
    currency: 'EUR',
    eurPerUnit: null,
    counts: true,
    valuations: values.map(([value, date], index) => ({ id: `${partial.id}-v${index}`, value, date, createdAt: at(index + 1) })),
    ...partial,
  };
}
const cash = (eur: number | null, extra: Partial<FinancialLine> = {}): FinancialLine => ({ key: 'cash:a', label: 'Banco', location: 'Banco', eur, currency: 'EUR', liquidity: 'available', cls: 'cash', financial: true, origin: 'ledger', ...extra });
const stocks = (eur: number): FinancialLine => ({ key: 'h:1', label: 'Fondo', location: 'Broker', eur, currency: 'EUR', liquidity: 'marketable', cls: 'investments', financial: true, origin: 'market' });

test('ejemplo de referencia: 315.000 − 155.000 = 160.000, liquidez 20.000', () => {
  const items = [
    item({ id: 'home', side: 'asset', kind: 'home', name: 'Vivienda' }, [[250_000, '2026-01-01']]),
    item({ id: 'mort', side: 'liability', kind: 'mortgage', name: 'Hipoteca', linkedAssetId: 'home' }, [[150_000, '2026-01-01']]),
    item({ id: 'car', side: 'asset', kind: 'vehicle', name: 'Coche' }, [[15_000, '2026-01-01']]),
    item({ id: 'carloan', side: 'liability', kind: 'vehicle_loan', name: 'Financiación', linkedAssetId: 'car' }, [[5_000, '2026-01-01']]),
  ];
  const view = computeWealth({ financial: [stocks(30_000), cash(20_000)], items, today: '2026-02-01' });
  assert.equal(view.assets.eur, 315_000);
  assert.equal(view.liabilities.eur, 155_000);
  assert.equal(view.net.eur, 160_000);
  assert.equal(view.liquidity.available.eur, 20_000);
  assert.equal(view.liquidity.marketable.eur, 30_000);
  assert.equal(view.liquidity.illiquid.eur, 265_000);
  assert.equal(view.financial.eur, 50_000);
  assert.equal(view.nonFinancial.eur, 265_000);
  assert.equal(view.invested.eur, 30_000);
  assert.equal(view.net.coverage.complete, true);
  const home = view.financed.find((row) => row.assetId === 'home')!;
  assert.deepEqual([home.valueEur, home.debtEur, home.netEur, home.financed], [250_000, 150_000, 100_000, 0.6]);
  // Cada importe cuenta una vez: la relación no suma ni resta nada más.
  assert.equal(view.byClass.total, 315_000);
  assert.equal(view.liabilitiesByKind.total, 155_000);
  assert.equal(view.largest?.label, 'Vivienda');
});

test('patrimonio negativo y cero: sin porcentajes sobre el neto', () => {
  const debt = item({ id: 'd', side: 'liability', kind: 'personal_loan', name: 'Préstamo' }, [[12_000, '2026-01-01']]);
  const negative = computeWealth({ financial: [cash(2_000)], items: [debt], today: '2026-02-01' });
  assert.equal(negative.net.eur, -10_000);
  assert.deepEqual(negative.netShares, { financial: null, nonFinancial: null });
  const zero = computeWealth({ financial: [cash(12_000)], items: [debt], today: '2026-02-01' });
  assert.equal(zero.net.eur, 0);
  assert.equal(zero.netShares.financial, null);
  const nothing = computeWealth({ financial: [], items: [], today: '2026-02-01' });
  assert.equal(nothing.net.eur, 0);
  assert.equal(nothing.largest, null);
  assert.deepEqual(nothing.byClass.slices, []);
});

test('pasivo sin activo asociado y activo sin pasivos', () => {
  const view = computeWealth({
    financial: [],
    items: [
      item({ id: 'card', side: 'liability', kind: 'card', name: 'Tarjeta' }, [[800, '2026-01-10']]),
      item({ id: 'gold', side: 'asset', kind: 'metal', name: 'Oro' }, [[3_000, '2026-01-10']]),
    ],
    today: '2026-02-01',
  });
  assert.equal(view.net.eur, 2_200);
  assert.deepEqual(view.financed, []);
  assert.equal(view.liquidity.illiquid.eur, 3_000);
});

test('actualizar y corregir valoraciones no cambia el pasado y deja traza', () => {
  const flat = item({ id: 'f', side: 'asset', kind: 'home', name: 'Piso' }, [[200_000, '2025-06-01'], [210_000, '2026-01-15']]);
  assert.equal(valuationOn(flat, '2025-12-31')?.value, 200_000);
  assert.equal(valuationOn(flat, '2026-01-15')?.value, 210_000);
  assert.equal(valuationOn(flat, '2025-05-31'), null);
  // Corrección: la de enero era 205.000; la original queda sustituida, no borrada.
  flat.valuations[1].supersededBy = 'fix';
  flat.valuations.push({ id: 'fix', value: 205_000, date: '2026-01-15', createdAt: at(5) });
  assert.equal(valuationOn(flat, '2026-01-20')?.value, 205_000);
  assert.equal(flat.valuations.length, 3);
  // Retirada (error): vuelve a valer la anterior.
  flat.valuations[2].voided = true;
  assert.equal(valuationOn(flat, '2026-01-20')?.value, 200_000);
  // Dos el mismo día: manda la última dada de alta.
  const twice = item({ id: 't', side: 'asset', kind: 'vehicle', name: 'Moto' }, [[5_000, '2026-01-01'], [4_800, '2026-01-01']]);
  assert.equal(valuationOn(twice, '2026-01-01')?.value, 4_800);
});

test('sin valoración o sin tipo de cambio: cifra incompleta, no se inventa', () => {
  const view = computeWealth({
    financial: [cash(null, { label: 'Cuenta USD', missing: 'Cuenta USD: sin tipo de cambio' })],
    items: [
      item({ id: 'n', side: 'asset', kind: 'collectible', name: 'Cuadro' }),
      item({ id: 'u', side: 'asset', kind: 'property', name: 'Apartamento', currency: 'USD' }, [[100_000, '2026-01-01']]),
      item({ id: 'g', side: 'asset', kind: 'property', name: 'Local', currency: 'GBP', eurPerUnit: 1.2 }, [[50_000, '2026-01-01']]),
    ],
    today: '2026-02-01',
  });
  assert.equal(view.assets.eur, 60_000);
  assert.equal(view.net.coverage.complete, false);
  assert.deepEqual(view.net.coverage.missing.sort(), ['Apartamento: sin tipo de cambio a euros', 'Cuadro: sin valoración', 'Cuenta USD: sin tipo de cambio'].sort());
  assert.equal(view.byCurrency.slices.find((row) => row.key === 'GBP')?.eur, 60_000);
});

test('excluidos del patrimonio y antigüedad de la valoración', () => {
  const view = computeWealth({
    financial: [cash(1_000)],
    items: [
      item({ id: 'x', side: 'asset', kind: 'collectible', name: 'Colección', counts: false }, [[9_000, '2025-01-01']]),
      item({ id: 'l', side: 'liability', kind: 'debt', name: 'Deuda', counts: false }, [[500, '2026-01-01']]),
    ],
    today: '2026-02-01',
  });
  assert.equal(view.net.eur, 1_000);
  const shown = view.items.find((row) => row.id === 'x')!;
  assert.equal(shown.eur, 9_000);
  assert.equal(shown.stale, true);
  assert.equal(shown.ageDays, 396);
});

test('serie de patrimonio neto: fechas efectivas, sin proyectar hacia atrás y cobertura', () => {
  const items = [
    item({ id: 'h', side: 'asset', kind: 'home', name: 'Piso', acquiredOn: '2025-12-01' }, [[200_000, '2026-01-10']]),
    item({ id: 'm', side: 'liability', kind: 'mortgage', name: 'Hipoteca' }, [[120_000, '2026-01-10'], [119_000, '2026-02-10']]),
    item({ id: 'usd', side: 'asset', kind: 'property', name: 'Casa USA', currency: 'USD', eurPerUnit: 0.9 }, [[10_000, '2026-01-01']]),
  ];
  const points = netWorthSeries(
    [
      { day: '2025-11-30', financialEur: 5_000, complete: true },
      { day: '2026-01-05', financialEur: 5_000, complete: true },
      { day: '2026-01-20', financialEur: 6_000, complete: true },
      { day: '2026-02-15', financialEur: 6_000, complete: true },
    ],
    items,
    '2026-02-15',
  );
  // Antes de adquirir el piso y sin la casa USA aún valorada: completo y solo cuentas.
  assert.deepEqual([points[0].netEur, points[0].complete], [5_000, true]);
  // Piso ya adquirido pero sin valorar: no se proyecta su valor; el día queda incompleto.
  assert.equal(points[1].netEur, 5_000);
  assert.equal(points[1].complete, false);
  // Con valoración del piso y la hipoteca; la casa USA sin cambio histórico → incompleto.
  assert.equal(points[2].netEur, 6_000 + 200_000 - 120_000);
  assert.equal(points[2].complete, false);
  // Hoy sí hay cambio: entra la casa USA; hipoteca con su valoración de febrero.
  assert.equal(points[3].netEur, 6_000 + 200_000 + 9_000 - 119_000);
  assert.equal(points[3].complete, true);
});

test('reglas de una valoración', () => {
  assert.equal(valuationProblem('asset', 100, '2026-01-01', '2026-02-01'), null);
  assert.match(valuationProblem('asset', -1, '2026-01-01', '2026-02-01')!, /negativo/);
  assert.match(valuationProblem('liability', -1, '2026-01-01', '2026-02-01')!, /negativa/);
  assert.match(valuationProblem('asset', 1, '2026-03-01', '2026-02-01')!, /futura/);
  assert.match(valuationProblem('asset', Number.NaN, '2026-01-01', '2026-02-01')!, /número/);
  assert.match(valuationProblem('asset', 1, '2026-02-30x', '2026-02-01')!, /fecha/);
  assert.equal(valuationProblem('liability', 0, '2026-01-01', '2026-02-01'), null);
});
