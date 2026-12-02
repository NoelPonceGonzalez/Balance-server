/**
 * 5.B — Balance Investments (cálculo puro). Rentabilidad económica, no fiscal: el informe de la renta (FIFO) no se toca.
 * Convenciones (D107):
 *  - Signo de los flujos del inversor: negativo = dinero que pone (compra, aportación); positivo = dinero que recibe
 *    (venta, dividendo, interés, valor final).
 *  - Coste de lo vendido: el coste medio que ya guarda el libro (`effects.costOfSold`), no el FIFO fiscal.
 *  - La comisión de una compra o venta ya está dentro del importe (la hoja lo dice: «no se resta otra vez»); solo los
 *    apuntes de tipo comisión restan aparte. Nada se cuenta dos veces.
 *  - Coste desconocido = desconocido: no se toma como cero ni se calcula una rentabilidad.
 *  - TWR con datos diarios: el flujo de un día ocurre al cierre de ese día y la foto de ese día ya lo incluye.
 */
import { roundMoney } from './finance.js';
import { shareOf } from './contracts.js';

export interface DatedFlow {
  date: string;
  amount: number;
}

export type XirrStatus = 'ok' | 'no_sign_change' | 'no_solution' | 'multiple' | 'invalid' | 'empty';

export interface XirrResult {
  status: XirrStatus;
  /** Tasa anual efectiva (0,1 = 10 %). Solo con status 'ok'. */
  annual: number | null;
  /** La misma rentabilidad sin anualizar, sobre el periodo real. */
  periodReturn: number | null;
  spanDays: number;
  /** Periodo de menos de 1 año: la anualizada no se enseña sin contexto. */
  short: boolean;
  /** Anualizada fuera de ±500 %: se enseña la del periodo. */
  extreme: boolean;
  iterations: number;
}

const DAY_MS = 86_400_000;
const XIRR_TOLERANCE = 1e-10;
const XIRR_MAX_ITERATIONS = 300;
const RATE_MIN = -0.999999;
const RATE_MAX = 1e12;

function dayIndex(date: string): number {
  return Math.round(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / DAY_MS);
}

/** Flujos del mismo día se suman (fechas repetidas); se descartan los nulos. */
export function groupFlows(flows: DatedFlow[]): DatedFlow[] {
  const byDay = new Map<string, number>();
  for (const flow of flows) {
    if (!Number.isFinite(flow.amount) || !/^\d{4}-\d{2}-\d{2}/.test(flow.date)) continue;
    const day = flow.date.slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + flow.amount);
  }
  return [...byDay.entries()]
    .filter(([, amount]) => Math.abs(amount) > 1e-9)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, amount]) => ({ date, amount }));
}

/**
 * XIRR (rentabilidad ponderada por el dinero). Raíz de Σ aᵢ·(1+r)^(−tᵢ/365) = 0 con días reales. Se buscan cambios de
 * signo en una malla de tasas (de −99,9999 % a +10¹⁴ %); con un solo tramo se afina por bisección hasta 1e-10 (máximo
 * 300 iteraciones). Sin cambio de signo en los flujos no hay solución; con varias raíces no se elige ninguna.
 */
export function xirr(input: DatedFlow[]): XirrResult {
  const flows = groupFlows(input);
  const base = { annual: null, periodReturn: null, short: false, extreme: false, iterations: 0 };
  if (flows.length < 2) return { status: 'empty', spanDays: 0, ...base };
  const start = dayIndex(flows[0].date);
  const times = flows.map((flow) => (dayIndex(flow.date) - start) / 365);
  const spanDays = dayIndex(flows[flows.length - 1].date) - start;
  if (spanDays <= 0) return { status: 'invalid', spanDays, ...base };
  const hasIn = flows.some((flow) => flow.amount < 0);
  const hasOut = flows.some((flow) => flow.amount > 0);
  if (!hasIn || !hasOut) return { status: 'no_sign_change', spanDays, ...base };
  const npv = (rate: number) => {
    let sum = 0;
    for (let index = 0; index < flows.length; index += 1) sum += flows[index].amount * Math.pow(1 + rate, -times[index]);
    return sum;
  };
  // Malla: densa cerca de 0, logarítmica hacia los extremos.
  const grid: number[] = [];
  for (let k = -60; k <= 60; k += 1) grid.push(Math.sign(k) * (Math.expm1(Math.abs(k) / 4) / 100));
  const candidates = [RATE_MIN, ...grid.filter((rate) => rate > RATE_MIN && rate < RATE_MAX), RATE_MAX].sort((a, b) => a - b);
  const brackets: [number, number][] = [];
  let previous = candidates[0];
  let previousValue = npv(previous);
  for (let index = 1; index < candidates.length; index += 1) {
    const rate = candidates[index];
    const value = npv(rate);
    if (Number.isFinite(previousValue) && Number.isFinite(value)) {
      if (value === 0) brackets.push([rate, rate]);
      else if (previousValue * value < 0) brackets.push([previous, rate]);
    }
    previous = rate;
    previousValue = value;
  }
  if (brackets.length === 0) return { status: 'no_solution', spanDays, ...base };
  if (brackets.length > 1) return { status: 'multiple', spanDays, ...base };
  let [low, high] = brackets[0];
  let lowValue = npv(low);
  let iterations = 0;
  while (high - low > XIRR_TOLERANCE * Math.max(1, Math.abs(low)) && iterations < XIRR_MAX_ITERATIONS) {
    const mid = (low + high) / 2;
    const value = npv(mid);
    if (!Number.isFinite(value)) return { status: 'invalid', spanDays, ...base, iterations };
    if (value === 0) {
      low = mid;
      high = mid;
      break;
    }
    if (lowValue * value < 0) high = mid;
    else {
      low = mid;
      lowValue = value;
    }
    iterations += 1;
  }
  const annual = (low + high) / 2;
  if (!Number.isFinite(annual)) return { status: 'invalid', spanDays, ...base, iterations };
  const periodReturn = Math.pow(1 + annual, spanDays / 365) - 1;
  return {
    status: 'ok',
    annual,
    periodReturn: Number.isFinite(periodReturn) ? periodReturn : null,
    spanDays,
    short: spanDays < 365,
    extreme: Math.abs(annual) > 5,
    iterations,
  };
}

/* ───────────── TWR ───────────── */

export interface ValuePoint {
  date: string;
  /** Valor del ámbito al cierre de ese día (ya incluye los flujos del día). null = sin dato fiable. */
  value: number | null;
}

export interface TwrSubperiod {
  from: string;
  to: string;
  return: number | null;
  method: 'exact' | 'dietz' | 'gap';
}

export interface TwrResult {
  status: 'exact' | 'estimate' | 'insufficient';
  /** Rentabilidad encadenada del periodo cubierto (0,1 = 10 %). */
  cumulative: number | null;
  /** Solo si el periodo cubierto es de al menos 365 días. */
  annual: number | null;
  from: string | null;
  to: string | null;
  spanDays: number;
  subperiods: TwrSubperiod[];
  /** Índice base 1 en cada punto encadenado (para caídas y volatilidad). */
  index: { date: string; value: number }[];
  gaps: string[];
}

/**
 * TWR: rentabilidad ponderada por el tiempo, sin el efecto de cuándo entra o sale dinero. Subperiodos entre fotos con
 * valor; en cada uno, r = (V₁ − F) / V₀ − 1 si todos sus flujos son del último día (exacto). Si hay flujos en días
 * intermedios se usa Dietz modificado (estimación identificada). Sin valor fiable en un extremo, el subperiodo es un
 * hueco: no se encadena y el resultado deja de ser exacto; si los huecos pesan, queda «cobertura insuficiente».
 */
export function twr(points: ValuePoint[], flows: DatedFlow[], unknownDates: string[] = []): TwrResult {
  const sorted = [...points].filter((point) => /^\d{4}-\d{2}-\d{2}/.test(point.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const grouped = groupFlows(flows);
  const empty: TwrResult = { status: 'insufficient', cumulative: null, annual: null, from: null, to: null, spanDays: 0, subperiods: [], index: [], gaps: [] };
  const valued = sorted.filter((point) => point.value != null && Number.isFinite(point.value));
  if (valued.length < 2) return { ...empty, gaps: ['Hacen falta al menos dos días con valor'] };
  // Empieza en el primer día con valor positivo (antes no había nada que medir).
  const firstIndex = sorted.findIndex((point) => point.value != null && point.value > 0);
  if (firstIndex < 0) return { ...empty, gaps: ['Sin valor invertido en el periodo'] };
  const series = sorted.slice(firstIndex);
  let growth = 1;
  let chained = 0;
  let estimate = false;
  const subperiods: TwrSubperiod[] = [];
  const gaps: string[] = [];
  const index: { date: string; value: number }[] = [{ date: series[0].date, value: 1 }];
  let anchor = series[0];
  for (let position = 1; position < series.length; position += 1) {
    const point = series[position];
    const inside = grouped.filter((flow) => flow.date > anchor.date && flow.date <= point.date);
    if (point.value == null || anchor.value == null) {
      if (point.value == null) continue;
      subperiods.push({ from: anchor.date, to: point.date, return: null, method: 'gap' });
      gaps.push(`${anchor.date} → ${point.date}: sin valor fiable`);
      anchor = point;
      continue;
    }
    const total = inside.reduce((sum, flow) => sum + flow.amount, 0);
    const begin = anchor.value;
    if (unknownDates.some((day) => day > anchor.date && day <= point.date)) {
      // Un flujo de valor desconocido (piezas sin precio, moneda sin cambio): ese tramo no se puede medir.
      subperiods.push({ from: anchor.date, to: point.date, return: null, method: 'gap' });
      gaps.push(`${anchor.date} → ${point.date}: movimiento sin valor conocido`);
      anchor = point;
      continue;
    }
    let result: number | null = null;
    let method: TwrSubperiod['method'] = 'exact';
    if (begin <= 0) {
      // Cartera vacía al empezar: todo lo que hay al final es dinero nuevo; no hay rentabilidad que medir.
      if (Math.abs(point.value - total) <= Math.max(0.01, Math.abs(total) * 1e-6)) result = 0;
      else method = 'gap';
    } else if (inside.every((flow) => flow.date === point.date)) {
      result = (point.value - total) / begin - 1;
    } else {
      const length = dayIndex(point.date) - dayIndex(anchor.date);
      const weighted = inside.reduce((sum, flow) => sum + flow.amount * ((dayIndex(point.date) - dayIndex(flow.date)) / length), 0);
      const denominator = begin + weighted;
      if (denominator > 0) {
        result = (point.value - begin - total) / denominator;
        method = 'dietz';
        estimate = true;
      } else method = 'gap';
    }
    if (result == null || !Number.isFinite(result) || result <= -1) {
      subperiods.push({ from: anchor.date, to: point.date, return: null, method: 'gap' });
      gaps.push(`${anchor.date} → ${point.date}: no se puede medir`);
    } else {
      growth *= 1 + result;
      chained += 1;
      subperiods.push({ from: anchor.date, to: point.date, return: result, method });
      index.push({ date: point.date, value: growth });
    }
    anchor = point;
  }
  const from = series[0].date;
  const to = index[index.length - 1].date;
  const spanDays = dayIndex(to) - dayIndex(from);
  const measured = subperiods.filter((row) => row.method !== 'gap');
  const gapDays = subperiods.filter((row) => row.method === 'gap').reduce((sum, row) => sum + (dayIndex(row.to) - dayIndex(row.from)), 0);
  if (chained === 0 || spanDays <= 0 || gapDays > spanDays * 0.1) {
    return { ...empty, from, to, spanDays, subperiods, index, gaps: gaps.length ? gaps : ['Sin subperiodos medibles'] };
  }
  const cumulative = growth - 1;
  return {
    status: estimate || gaps.length > 0 || measured.length < subperiods.length ? 'estimate' : 'exact',
    cumulative,
    annual: spanDays >= 365 ? Math.pow(growth, 365 / spanDays) - 1 : null,
    from,
    to,
    spanDays,
    subperiods,
    index,
    gaps,
  };
}

/** Volatilidad anualizada de los subperiodos de un día exactos (√365, días naturales: hay cripto). Histórica, no previsión. */
export function volatility(result: TwrResult, minimum = 20): number | null {
  const daily = result.subperiods.filter((row) => row.method === 'exact' && row.return != null && Math.round((Date.parse(`${row.to}T00:00:00Z`) - Date.parse(`${row.from}T00:00:00Z`)) / DAY_MS) === 1).map((row) => row.return as number);
  if (daily.length < minimum) return null;
  const mean = daily.reduce((sum, value) => sum + value, 0) / daily.length;
  const variance = daily.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (daily.length - 1);
  return Math.sqrt(variance) * Math.sqrt(365);
}

/** Máxima caída del índice encadenado (0,2 = −20 %). null si no hay al menos 3 puntos. */
export function maxDrawdown(index: { value: number }[]): number | null {
  if (index.length < 3) return null;
  let peak = index[0].value;
  let worst = 0;
  for (const point of index) {
    if (point.value > peak) peak = point.value;
    if (peak > 0) worst = Math.max(worst, (peak - point.value) / peak);
  }
  return worst;
}

/* ───────────── Posiciones ───────────── */

export interface InvestMove {
  id: string;
  type: string;
  date: string;
  /** En euros (null si no se puede convertir). */
  eur: number | null;
  holdingId: string | null;
  quantity: number | null;
  direction?: 'in' | 'out' | null;
  /** Coste de lo vendido en euros (coste medio del libro). */
  costOfSoldEur?: number | null;
  /** Comisión informativa en euros (ya incluida en el importe de la compra o venta). */
  feeEur?: number | null;
  /** Retención de un dividendo en euros (el importe es lo cobrado, neto). */
  withholdingEur?: number | null;
  category?: string;
}

export interface PositionInput {
  id: string;
  name: string;
  accountId: string;
  assetClass: string;
  currency: string;
  quantity: number;
  /** Valor actual en euros (null si falta precio o cambio). */
  valueEur: number | null;
  /** Coste de lo que queda en euros (null si se desconoce). */
  costEur: number | null;
}

export type IncomeKind = 'dividend' | 'interest' | 'reward';

export function incomeKind(category: string | undefined): IncomeKind {
  const text = (category || '').toLowerCase();
  if (/inter[eé]s/.test(text)) return 'interest';
  if (/dividend/.test(text)) return 'dividend';
  return 'reward';
}

export interface PositionMetrics {
  id: string;
  name: string;
  accountId: string;
  assetClass: string;
  currency: string;
  quantity: number;
  valueEur: number | null;
  costEur: number | null;
  unrealizedEur: number | null;
  /** Ganancia no realizada / coste de lo que queda. null sin coste positivo. */
  unrealizedPct: number | null;
  realizedEur: number | null;
  dividendsEur: number;
  interestEur: number;
  rewardsEur: number;
  withholdingEur: number;
  /** Comisiones informativas (ya dentro de compras y ventas). */
  feesInsideEur: number;
  buysEur: number;
  sellsEur: number;
  /** realizada + no realizada + cobros. null si falta alguna parte. */
  totalEur: number | null;
  /** total / dinero puesto en compras. */
  totalPct: number | null;
  /** Los movimientos explican la cantidad actual (compras − ventas ± ajustes). */
  reconciled: boolean;
  xirr: XirrResult | null;
  /** Flujos usados en su XIRR (incluido el valor final); vacío si la posición no está cubierta. */
  flows: DatedFlow[];
  missing: string[];
}

const QTY_TOLERANCE = 1e-8;

export function positionMetrics(position: PositionInput, moves: InvestMove[], today: string): PositionMetrics {
  const mine = moves.filter((move) => move.holdingId === position.id);
  const missing: string[] = [];
  let buys = 0;
  let sells = 0;
  let realized: number | null = 0;
  let dividends = 0;
  let interest = 0;
  let rewards = 0;
  let withholding = 0;
  let feesInside = 0;
  let quantity = 0;
  let flowsKnown = true;
  const flows: DatedFlow[] = [];
  for (const move of mine) {
    if (move.eur == null) {
      flowsKnown = false;
      missing.push(`${move.date}: importe sin cambio a euros`);
    }
    const eur = move.eur ?? 0;
    if (move.feeEur) feesInside = roundMoney(feesInside + move.feeEur);
    if (move.type === 'buy') {
      buys = roundMoney(buys + eur);
      quantity += move.quantity || 0;
      flows.push({ date: move.date, amount: -eur });
    } else if (move.type === 'sell') {
      sells = roundMoney(sells + eur);
      quantity -= move.quantity || 0;
      flows.push({ date: move.date, amount: eur });
      if (move.costOfSoldEur == null) {
        realized = null;
        missing.push(`${move.date}: venta sin coste conocido`);
      } else if (realized != null) realized = roundMoney(realized + eur - move.costOfSoldEur);
    } else if (move.type === 'reward') {
      const kind = incomeKind(move.category);
      if (kind === 'dividend') dividends = roundMoney(dividends + eur);
      else if (kind === 'interest') interest = roundMoney(interest + eur);
      else rewards = roundMoney(rewards + eur);
      if (move.withholdingEur) withholding = roundMoney(withholding + move.withholdingEur);
      flows.push({ date: move.date, amount: eur });
      if (move.quantity && move.quantity > 0) quantity += move.quantity;
    } else if (move.type === 'adjustment') {
      // Añadir o sacar piezas sin precio: cambia la cantidad, pero no se sabe a qué valor (no hay flujo fiable).
      quantity += (move.direction === 'out' ? -1 : 1) * (move.quantity || 0);
      flowsKnown = false;
      missing.push(`${move.date}: pieza añadida o sacada sin precio`);
    } else if (move.type === 'transfer') {
      quantity += (move.direction === 'out' ? -1 : 1) * (move.quantity || 0);
      flowsKnown = false;
      missing.push(`${move.date}: traspaso de piezas entre cuentas`);
    }
  }
  const reconciled = Math.abs(quantity - position.quantity) <= Math.max(QTY_TOLERANCE, Math.abs(position.quantity) * 1e-9);
  if (!reconciled) missing.push('Los movimientos no explican toda la cantidad (piezas apuntadas antes o a mano)');
  const unrealized = position.valueEur != null && position.costEur != null ? roundMoney(position.valueEur - position.costEur) : null;
  if (position.costEur == null && position.quantity > 0) missing.push('Coste de adquisición desconocido');
  if (position.valueEur == null && position.quantity > 0) missing.push('Sin valor actual en euros');
  const income = roundMoney(dividends + interest + rewards);
  const openPart = position.quantity > 0 ? unrealized : 0;
  const total = realized == null || openPart == null ? null : roundMoney(realized + openPart + income);
  let xirrResult: XirrResult | null = null;
  let used: DatedFlow[] = [];
  if (reconciled && flowsKnown && (position.quantity <= 0 || position.valueEur != null)) {
    used = [...flows];
    if (position.quantity > 0 && position.valueEur != null) used.push({ date: today, amount: position.valueEur });
    xirrResult = xirr(used);
  }
  return {
    id: position.id,
    name: position.name,
    accountId: position.accountId,
    assetClass: position.assetClass,
    currency: position.currency,
    quantity: position.quantity,
    valueEur: position.valueEur,
    costEur: position.costEur,
    unrealizedEur: unrealized,
    unrealizedPct: unrealized != null && position.costEur != null ? shareOf(unrealized, position.costEur) : null,
    realizedEur: realized,
    dividendsEur: dividends,
    interestEur: interest,
    rewardsEur: rewards,
    withholdingEur: withholding,
    feesInsideEur: feesInside,
    buysEur: buys,
    sellsEur: sells,
    totalEur: total,
    totalPct: total != null ? shareOf(total, buys) : null,
    reconciled,
    xirr: xirrResult,
    flows: used,
    missing,
  };
}

export interface PortfolioMetrics {
  valueEur: number;
  valueComplete: boolean;
  /** Coste de las posiciones abiertas (solo las de coste conocido). */
  openCostEur: number;
  openCostComplete: boolean;
  /** Coste de lo vendido (coste medio del libro). */
  closedCostEur: number | null;
  /** Efectivo recibido por ventas. */
  salesEur: number;
  buysEur: number;
  unrealizedEur: number | null;
  unrealizedPct: number | null;
  realizedEur: number | null;
  dividendsEur: number;
  interestEur: number;
  rewardsEur: number;
  withholdingEur: number;
  /** Comisiones apuntadas aparte (restan del resultado). */
  standaloneFeesEur: number;
  /** Comisiones informativas dentro de compras y ventas (no restan otra vez). */
  feesInsideEur: number;
  totalEur: number | null;
  xirr: XirrResult;
  /** Parte del valor actual con flujos completos (cubierta por la XIRR del conjunto). */
  xirrCoverage: number | null;
  excludedFromXirr: string[];
}

/**
 * Conjunto de inversiones. La XIRR usa solo posiciones cuyos movimientos explican la cantidad y tienen valor; las demás
 * se listan como excluidas y se informa qué parte del valor cubre. Las comisiones apuntadas aparte restan.
 */
export function portfolioMetrics(positions: PositionMetrics[], standaloneFees: DatedFlow[], unlinkedIncome: { date: string; eur: number; kind: IncomeKind; withholdingEur?: number | null }[], today: string): PortfolioMetrics {
  let value = 0;
  let valueComplete = true;
  let openCost = 0;
  let openCostComplete = true;
  let closedCost: number | null = 0;
  let unrealized: number | null = 0;
  let realized: number | null = 0;
  let dividends = 0;
  let interest = 0;
  let rewards = 0;
  let withholding = 0;
  let feesInside = 0;
  let sales = 0;
  let buys = 0;
  const flows: DatedFlow[] = [];
  const excluded: string[] = [];
  let covered = 0;
  void today;
  for (const position of positions) {
    if (position.quantity > 0) {
      if (position.valueEur == null) valueComplete = false;
      else value = roundMoney(value + position.valueEur);
      if (position.costEur == null) openCostComplete = false;
      else openCost = roundMoney(openCost + position.costEur);
      if (position.unrealizedEur == null) unrealized = null;
      else if (unrealized != null) unrealized = roundMoney(unrealized + position.unrealizedEur);
    }
    if (position.realizedEur == null) {
      realized = null;
      closedCost = null;
    } else if (realized != null) realized = roundMoney(realized + position.realizedEur);
    if (closedCost != null && position.realizedEur != null) closedCost = roundMoney(closedCost + (position.sellsEur - position.realizedEur));
    dividends = roundMoney(dividends + position.dividendsEur);
    interest = roundMoney(interest + position.interestEur);
    rewards = roundMoney(rewards + position.rewardsEur);
    withholding = roundMoney(withholding + position.withholdingEur);
    feesInside = roundMoney(feesInside + position.feesInsideEur);
    sales = roundMoney(sales + position.sellsEur);
    buys = roundMoney(buys + position.buysEur);
    if (position.flows.length > 0) {
      flows.push(...position.flows);
      covered = roundMoney(covered + (position.quantity > 0 ? position.valueEur ?? 0 : 0));
    } else if (position.quantity > 0 || position.sellsEur > 0) {
      excluded.push(position.name);
    }
  }
  for (const income of unlinkedIncome) {
    if (income.kind === 'dividend') dividends = roundMoney(dividends + income.eur);
    else if (income.kind === 'interest') interest = roundMoney(interest + income.eur);
    else rewards = roundMoney(rewards + income.eur);
    if (income.withholdingEur) withholding = roundMoney(withholding + income.withholdingEur);
  }
  const fees = roundMoney(standaloneFees.reduce((sum, fee) => sum + Math.abs(fee.amount), 0));
  // Cobros sin pieza y comisiones aparte solo entran en la XIRR si no se ha excluido ninguna posición
  // (si no, se atribuirían a una parte del conjunto que no es la medida).
  if (excluded.length === 0) {
    for (const income of unlinkedIncome) flows.push({ date: income.date, amount: income.eur });
    for (const fee of standaloneFees) flows.push({ date: fee.date, amount: -Math.abs(fee.amount) });
  }
  const income = roundMoney(dividends + interest + rewards);
  const total = realized == null || unrealized == null ? null : roundMoney(realized + unrealized + income - fees);
  return {
    valueEur: value,
    valueComplete,
    openCostEur: openCost,
    openCostComplete,
    closedCostEur: closedCost,
    salesEur: sales,
    buysEur: buys,
    unrealizedEur: unrealized,
    unrealizedPct: unrealized != null && openCostComplete ? shareOf(unrealized, openCost) : null,
    realizedEur: realized,
    dividendsEur: dividends,
    interestEur: interest,
    rewardsEur: rewards,
    withholdingEur: withholding,
    standaloneFeesEur: fees,
    feesInsideEur: feesInside,
    totalEur: total,
    xirr: xirr(flows),
    xirrCoverage: value > 0 ? shareOf(covered, value) : null,
    excludedFromXirr: excluded,
  };
}

/* ───────────── Concentración ───────────── */

export interface Weight {
  key: string;
  label: string;
  eur: number;
  share: number | null;
}

export function weights(rows: { key: string; label: string; eur: number | null }[]): { total: number; rows: Weight[]; unknown: number } {
  const known = rows.filter((row) => row.eur != null && row.eur > 0) as { key: string; label: string; eur: number }[];
  const unknown = rows.length - known.length;
  const merged = new Map<string, { label: string; eur: number }>();
  for (const row of known) {
    const current = merged.get(row.key) || { label: row.label, eur: 0 };
    current.eur = roundMoney(current.eur + row.eur);
    merged.set(row.key, current);
  }
  const total = roundMoney([...merged.values()].reduce((sum, row) => sum + row.eur, 0));
  return {
    total,
    rows: [...merged.entries()].map(([key, row]) => ({ key, label: row.label, eur: row.eur, share: shareOf(row.eur, total) })).sort((a, b) => b.eur - a.eur),
    unknown,
  };
}

/** Peso de la mayor posición y de las cinco mayores sobre el valor conocido. Descriptivo, no una puntuación. */
export function concentration(rows: Weight[]): { top1: number | null; top5: number | null; count: number } {
  const shares = rows.map((row) => row.share ?? 0);
  if (!rows.length) return { top1: null, top5: null, count: 0 };
  return { top1: shares[0] ?? null, top5: shares.slice(0, 5).reduce((sum, share) => sum + share, 0), count: rows.length };
}
