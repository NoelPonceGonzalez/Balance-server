/**
 * 5.A — Balance Wealth (cálculo puro). Activos y pasivos con valoraciones fechadas, patrimonio neto, financiación,
 * liquidez, distribución y evolución. Reglas (D106):
 *  - Patrimonio neto = activos incluidos − pasivos incluidos. Las cuentas y posiciones entran como hoy (mismo
 *    `valuePortfolio` del Resumen); los bienes y deudas manuales, por su última valoración vigente.
 *  - Una valoración no es un movimiento: no crea ingresos, gastos, aportaciones ni efectivo.
 *  - Las valoraciones no se sobrescriben: corregir crea una nueva que sustituye a la anterior (queda la traza) y
 *    actualizar el valor de hoy no cambia el pasado. Sin valoración en una fecha, no se inventa ninguna.
 *  - Un pasivo enlazado a un activo solo informa (valor, deuda, neto, % financiado): cada importe cuenta una vez.
 *  - Porcentajes con denominador explícito; sin porcentajes sobre un patrimonio neto cero o negativo.
 */
import { roundMoney, toEur } from './finance.js';
import { addTo, emptyFigure, shareOf, type Coverage, type Figure } from './contracts.js';

export type WealthSide = 'asset' | 'liability';
export const ASSET_KINDS = ['home', 'property', 'vehicle', 'metal', 'collectible', 'deposit', 'financial_other', 'other'] as const;
export const LIABILITY_KINDS = ['mortgage', 'personal_loan', 'vehicle_loan', 'debt', 'card', 'other_liability'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export type LiabilityKind = (typeof LIABILITY_KINDS)[number];
export type Liquidity = 'available' | 'reserved' | 'marketable' | 'illiquid';
export const LIQUIDITIES: Liquidity[] = ['available', 'reserved', 'marketable', 'illiquid'];

export const KIND_LABEL: Record<string, string> = {
  home: 'Vivienda', property: 'Inmueble', vehicle: 'Vehículo', metal: 'Metales preciosos', collectible: 'Coleccionable',
  deposit: 'Depósito', financial_other: 'Otro activo financiero', other: 'Otro bien',
  mortgage: 'Hipoteca', personal_loan: 'Préstamo personal', vehicle_loan: 'Financiación de vehículo', debt: 'Deuda',
  card: 'Tarjeta', other_liability: 'Otro pasivo',
};

export const LIQUIDITY_LABEL: Record<Liquidity, string> = {
  available: 'Efectivo disponible',
  reserved: 'Efectivo reservado',
  marketable: 'Inversiones negociables',
  illiquid: 'Activos ilíquidos',
};

/** Días a partir de los cuales una valoración manual se marca como antigua. */
export const STALE_DAYS: Record<WealthSide, number> = { asset: 180, liability: 62 };

export interface ValuationEntry {
  id: string;
  value: number;
  /** Fecha efectiva (YYYY-MM-DD): desde cuándo vale. */
  date: string;
  note?: string;
  createdAt: string;
  /** Corrección que la sustituye (la entrada queda, pero ya no cuenta). */
  supersededBy?: string | null;
  /** Retirada (p. ej. un error); queda en la traza. */
  voided?: boolean;
}

export interface WealthItemSnap {
  id: string;
  side: WealthSide;
  kind: string;
  name: string;
  currency: string;
  /** Euros por unidad de `currency` (a mano, como en las cuentas). null si no es EUR y no hay tipo. */
  eurPerUnit: number | null;
  liquidity?: Liquidity | null;
  /** false = se guarda y se enseña, pero no entra en el patrimonio. */
  counts: boolean;
  /** Pasivo que financia este activo (informativo). */
  linkedAssetId?: string | null;
  acquisitionValue?: number | null;
  acquiredOn?: string | null;
  valuations: ValuationEntry[];
}

export function isFinancialKind(kind: string): boolean {
  return kind === 'deposit' || kind === 'financial_other';
}

export function defaultLiquidity(kind: string): Liquidity {
  if (kind === 'deposit') return 'reserved';
  if (kind === 'financial_other') return 'marketable';
  return 'illiquid';
}

/** Valoraciones que cuentan, de la más antigua a la más reciente (por fecha efectiva y, a igual fecha, por alta). */
export function effectiveValuations(entries: ValuationEntry[]): ValuationEntry[] {
  return entries
    .filter((entry) => !entry.voided && !entry.supersededBy && Number.isFinite(entry.value))
    .sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) : a.date < b.date ? -1 : 1));
}

/** Valor vigente en `day`: la última valoración con fecha ≤ day. Antes de la primera, null (no se proyecta hacia atrás). */
export function valuationOn(item: Pick<WealthItemSnap, 'valuations'>, day: string): ValuationEntry | null {
  let found: ValuationEntry | null = null;
  for (const entry of effectiveValuations(item.valuations)) {
    if (entry.date <= day) found = entry;
    else break;
  }
  return found;
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Una línea del patrimonio que ya existía (cuenta, posición o extra), clasificada para Wealth. */
export interface FinancialLine {
  key: string;
  label: string;
  /** Dónde está (cuenta o «Extras»). */
  location: string;
  eur: number | null;
  currency: string;
  liquidity: Liquidity;
  /** Clase para la distribución: efectivo, inversiones, cripto, bienes… */
  cls: string;
  financial: boolean;
  origin: 'ledger' | 'market' | 'manual';
  missing?: string;
}

export interface Slice {
  key: string;
  label: string;
  eur: number;
  /** Proporción del denominador indicado en `denominator` (0–1), o null si no hay denominador válido. */
  share: number | null;
}

export interface Distribution {
  denominator: 'assets' | 'liabilities';
  total: number;
  slices: Slice[];
}

export interface ItemView {
  id: string;
  side: WealthSide;
  kind: string;
  kindLabel: string;
  name: string;
  currency: string;
  value: number | null;
  eur: number | null;
  valuedOn: string | null;
  ageDays: number | null;
  stale: boolean;
  counts: boolean;
  liquidity: Liquidity | null;
  linkedAssetId: string | null;
  acquisitionValue: number | null;
  acquiredOn: string | null;
  /** Resultado frente al valor de adquisición (solo activos, misma moneda). Revalorización, no ingreso. */
  sinceAcquisition: number | null;
  missing: string | null;
}

export interface Financed {
  assetId: string;
  name: string;
  valueEur: number | null;
  debtEur: number | null;
  netEur: number | null;
  /** Deuda / valor (0–1). null si el valor no es positivo o falta un dato. */
  financed: number | null;
  liabilityIds: string[];
}

export interface WealthView {
  asOf: string;
  assets: Figure;
  liabilities: Figure;
  net: Figure;
  financial: Figure;
  nonFinancial: Figure;
  liquidity: Record<Liquidity, Figure>;
  /** Activos financieros negociables (inversiones a precio de mercado o manual). */
  invested: Figure;
  financed: Financed[];
  byClass: Distribution;
  byCurrency: Distribution;
  byLiquidity: Distribution;
  byLocation: Distribution;
  liabilitiesByKind: Distribution;
  /** Proporción de cada parte sobre el patrimonio neto; null si el neto es ≤ 0 o incompleto. */
  netShares: { financial: number | null; nonFinancial: number | null };
  /** Mayor activo / activos totales. */
  largest: { label: string; share: number | null } | null;
  items: ItemView[];
  coverage: Coverage;
}

function itemEur(item: WealthItemSnap, value: number): number | null {
  const converted = toEur(value, item.currency, item.eurPerUnit);
  return converted.ok ? converted.eur : null;
}

function distribution(denominator: 'assets' | 'liabilities', buckets: Map<string, { label: string; eur: number }>): Distribution {
  const total = roundMoney([...buckets.values()].reduce((sum, row) => sum + row.eur, 0));
  const slices = [...buckets.entries()]
    .filter(([, row]) => row.eur !== 0)
    .map(([key, row]) => ({ key, label: row.label, eur: roundMoney(row.eur), share: shareOf(row.eur, total) }))
    .sort((a, b) => b.eur - a.eur);
  return { denominator, total, slices };
}

function bump(map: Map<string, { label: string; eur: number }>, key: string, label: string, eur: number) {
  const row = map.get(key) || { label, eur: 0 };
  row.eur = roundMoney(row.eur + eur);
  map.set(key, row);
}

export function computeWealth(input: { financial: FinancialLine[]; items: WealthItemSnap[]; today: string }): WealthView {
  const { today } = input;
  const assets = emptyFigure();
  const liabilities = emptyFigure();
  const financial = emptyFigure();
  const nonFinancial = emptyFigure();
  const invested = emptyFigure();
  const liquidity = Object.fromEntries(LIQUIDITIES.map((key) => [key, emptyFigure()])) as Record<Liquidity, Figure>;
  const byClass = new Map<string, { label: string; eur: number }>();
  const byCurrency = new Map<string, { label: string; eur: number }>();
  const byLiquidity = new Map<string, { label: string; eur: number }>();
  const byLocation = new Map<string, { label: string; eur: number }>();
  const liabilityKinds = new Map<string, { label: string; eur: number }>();
  let largest: { label: string; eur: number } | null = null;

  const addAsset = (line: { label: string; eur: number | null; financial: boolean; liquidity: Liquidity; cls: string; clsLabel: string; currency: string; location: string; origin: 'ledger' | 'market' | 'manual'; missing: string }) => {
    addTo(assets, line.eur, line.missing, line.origin);
    addTo(line.financial ? financial : nonFinancial, line.eur, line.missing, line.origin);
    addTo(liquidity[line.liquidity], line.eur, line.missing, line.origin);
    if (line.financial && line.liquidity === 'marketable') addTo(invested, line.eur, line.missing, line.origin);
    if (line.eur == null || line.eur === 0) return;
    bump(byClass, line.cls, line.clsLabel, line.eur);
    bump(byCurrency, line.currency, line.currency, line.eur);
    bump(byLiquidity, line.liquidity, LIQUIDITY_LABEL[line.liquidity], line.eur);
    bump(byLocation, line.location, line.location, line.eur);
    if (line.eur > 0 && (!largest || line.eur > largest.eur)) largest = { label: line.label, eur: line.eur };
  };

  for (const line of input.financial) {
    addAsset({
      label: line.label,
      eur: line.eur,
      financial: line.financial,
      liquidity: line.liquidity,
      cls: line.cls,
      clsLabel: CLASS_LABEL[line.cls] || line.cls,
      currency: line.currency.toUpperCase(),
      location: line.location,
      origin: line.origin,
      missing: line.missing || `${line.label}: sin valor en euros`,
    });
  }

  const views: ItemView[] = [];
  const assetValue = new Map<string, number | null>();
  for (const item of input.items) {
    const current = valuationOn(item, today);
    const eur = current ? itemEur(item, current.value) : null;
    const missing = !current ? `${item.name}: sin valoración` : eur == null ? `${item.name}: sin tipo de cambio a euros` : null;
    const liquid = item.side === 'asset' ? item.liquidity || defaultLiquidity(item.kind) : null;
    const age = current ? daysBetween(current.date, today) : null;
    views.push({
      id: item.id,
      side: item.side,
      kind: item.kind,
      kindLabel: KIND_LABEL[item.kind] || item.kind,
      name: item.name,
      currency: item.currency,
      value: current ? current.value : null,
      eur,
      valuedOn: current ? current.date : null,
      ageDays: age,
      stale: age != null && age > STALE_DAYS[item.side],
      counts: item.counts,
      liquidity: liquid,
      linkedAssetId: item.side === 'liability' ? item.linkedAssetId || null : null,
      acquisitionValue: item.acquisitionValue ?? null,
      acquiredOn: item.acquiredOn ?? null,
      sinceAcquisition: item.side === 'asset' && current && item.acquisitionValue != null ? roundMoney(current.value - item.acquisitionValue) : null,
      missing,
    });
    if (item.side === 'asset') assetValue.set(item.id, eur);
    if (!item.counts) continue;
    if (item.side === 'asset') {
      const fin = isFinancialKind(item.kind);
      addAsset({
        label: item.name,
        eur,
        financial: fin,
        liquidity: liquid as Liquidity,
        cls: item.kind,
        clsLabel: KIND_LABEL[item.kind] || item.kind,
        currency: item.currency.toUpperCase(),
        location: 'Bienes y activos manuales',
        origin: 'manual',
        missing: missing || '',
      });
    } else {
      addTo(liabilities, eur, missing || '', 'manual');
      if (eur != null && eur !== 0) bump(liabilityKinds, item.kind, KIND_LABEL[item.kind] || item.kind, eur);
    }
  }

  const financed: Financed[] = [];
  const byAsset = new Map<string, WealthItemSnap[]>();
  for (const item of input.items) {
    if (item.side !== 'liability' || !item.linkedAssetId || !item.counts) continue;
    byAsset.set(item.linkedAssetId, [...(byAsset.get(item.linkedAssetId) || []), item]);
  }
  for (const [assetId, debts] of byAsset) {
    const asset = input.items.find((item) => item.id === assetId && item.side === 'asset');
    if (!asset) continue;
    const valueEur = assetValue.get(assetId) ?? null;
    let debtEur: number | null = 0;
    for (const debt of debts) {
      const current = valuationOn(debt, today);
      const eur = current ? itemEur(debt, current.value) : null;
      debtEur = eur == null || debtEur == null ? null : roundMoney(debtEur + eur);
    }
    financed.push({
      assetId,
      name: asset.name,
      valueEur,
      debtEur,
      netEur: valueEur == null || debtEur == null ? null : roundMoney(valueEur - debtEur),
      financed: valueEur == null || debtEur == null ? null : shareOf(debtEur, valueEur),
      liabilityIds: debts.map((debt) => debt.id),
    });
  }

  const net = emptyFigure();
  net.eur = assets.eur == null || liabilities.eur == null ? null : roundMoney(assets.eur - liabilities.eur);
  net.origin = [...new Set([...assets.origin, ...liabilities.origin])];
  net.coverage = {
    complete: assets.coverage.complete && liabilities.coverage.complete,
    missing: [...assets.coverage.missing, ...liabilities.coverage.missing],
  };
  const netOk = net.coverage.complete && net.eur != null && net.eur > 0;
  const assetsTotal = assets.eur ?? 0;
  const top = largest as { label: string; eur: number } | null;
  return {
    asOf: today,
    assets,
    liabilities,
    net,
    financial,
    nonFinancial,
    liquidity,
    invested,
    financed,
    byClass: distribution('assets', byClass),
    byCurrency: distribution('assets', byCurrency),
    byLiquidity: distribution('assets', byLiquidity),
    byLocation: distribution('assets', byLocation),
    liabilitiesByKind: distribution('liabilities', liabilityKinds),
    netShares: {
      financial: netOk && financial.eur != null ? shareOf(financial.eur, net.eur) : null,
      nonFinancial: netOk && nonFinancial.eur != null ? shareOf(nonFinancial.eur, net.eur) : null,
    },
    largest: top ? { label: top.label, share: shareOf(top.eur, assetsTotal) } : null,
    items: views,
    coverage: net.coverage,
  };
}

export const CLASS_LABEL: Record<string, string> = {
  cash: 'Efectivo',
  investments: 'Inversiones',
  crypto: 'Criptomonedas',
  goods: 'Bienes',
  extras: 'Extras',
  ...KIND_LABEL,
};

export interface SeriesPoint {
  day: string;
  /** Cuentas y posiciones de ese día (las fotos diarias de siempre). */
  financialEur: number | null;
  complete: boolean;
}

export interface NetWorthPoint {
  day: string;
  financialEur: number | null;
  assetsEur: number;
  liabilitiesEur: number;
  netEur: number | null;
  /** false si ese día falta algún dato (foto incompleta, bien sin valoración aún, moneda sin cambio histórico). */
  complete: boolean;
  missing: string[];
}

/**
 * A.7 — Serie de patrimonio neto, distinta de la del Resumen (que no cambia): para cada foto diaria suma los bienes y
 * resta las deudas con la valoración vigente ESE día. Antes de la primera valoración de un bien no se proyecta nada;
 * si se sabe que ya existía (fecha de adquisición anterior), el día queda incompleto. En otra moneda solo hay tipo de
 * cambio actual: los días anteriores a hoy quedan incompletos para ese bien (no se aplica el cambio de hoy al pasado).
 */
export function netWorthSeries(points: SeriesPoint[], items: WealthItemSnap[], today: string): NetWorthPoint[] {
  const counted = items.filter((item) => item.counts);
  return points.map((point) => {
    let assetsEur = 0;
    let liabilitiesEur = 0;
    const missing: string[] = [];
    let complete = point.complete && point.financialEur != null;
    if (!point.complete || point.financialEur == null) missing.push('Cuentas y posiciones incompletas ese día');
    for (const item of counted) {
      const entry = valuationOn(item, point.day);
      if (!entry) {
        if (item.acquiredOn && item.acquiredOn <= point.day) {
          complete = false;
          missing.push(`${item.name}: sin valoración ese día`);
        }
        continue;
      }
      const sameCurrency = item.currency.toUpperCase() === 'EUR';
      if (!sameCurrency && point.day !== today) {
        complete = false;
        missing.push(`${item.name}: sin tipo de cambio de ese día`);
        continue;
      }
      const eur = itemEur(item, entry.value);
      if (eur == null) {
        complete = false;
        missing.push(`${item.name}: sin tipo de cambio`);
        continue;
      }
      if (item.side === 'asset') assetsEur = roundMoney(assetsEur + eur);
      else liabilitiesEur = roundMoney(liabilitiesEur + eur);
    }
    return {
      day: point.day,
      financialEur: point.financialEur,
      assetsEur,
      liabilitiesEur,
      netEur: point.financialEur == null ? null : roundMoney(point.financialEur + assetsEur - liabilitiesEur),
      complete,
      missing,
    };
  });
}

/** Reglas al añadir o corregir una valoración (texto para el usuario o null). */
export function valuationProblem(side: WealthSide, value: number, date: string, today: string): string | null {
  if (!Number.isFinite(value)) return 'El valor no es un número.';
  if (value < 0) return side === 'liability' ? 'La deuda pendiente no puede ser negativa.' : 'El valor no puede ser negativo.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return 'La fecha no es válida.';
  if (date > today) return 'La valoración no puede tener fecha futura.';
  return null;
}
