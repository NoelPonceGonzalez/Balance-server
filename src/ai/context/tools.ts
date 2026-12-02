/**
 * MACROFASE 04 (B) — Herramientas de lectura financiera para el asistente.
 *
 * Reglas:
 *  · Solo lectura y simulación. Ninguna escribe, mueve dinero ni cambia presupuestos u objetivos.
 *  · Nada de SQL, consultas libres, código ni archivos: cada herramienta es una función cerrada con argumentos
 *    validados (enteros acotados, enumeraciones). Ningún argumento identifica a un usuario: el servidor lo fija.
 *  · Cada resultado lleva fecha, calidad, base (confirmado/previsto), origen y lo que falta. null = no se sabe.
 *  · Los textos que escribe el usuario o llegan de fuera (nombres de posiciones, categorías, objetivos, eventos)
 *    pasan por `untrusted`: son datos, nunca instrucciones.
 *  · Lo compartido: solo la posición propia, y solo si el usuario lo permite (includeShared).
 */
import { scenarios } from '../../domain/planning.js';
import type { Basis, ContextItem, Quality } from '../../domain/context-index.js';
import type { Origin } from '../../domain/contracts.js';
import { untrusted } from '../redact.js';
import { schemaProblems } from '../schema.js';
import type { AiToolSpec } from '../types.js';
import { SnapshotCache, type Fact, type FinancialContext, type ToolContext, type ToolDefinition, type ToolResult } from './types.js';

const round2 = (value: number) => Math.round(value * 100) / 100;
const eur = (value: number | null | undefined): number | null => (value == null || !Number.isFinite(value) ? null : round2(value));
/** Proporción 0..1 → porcentaje con un decimal. */
const pct = (share: number | null | undefined): number | null => (share == null || !Number.isFinite(share) ? null : Math.round(share * 1000) / 10);
const fact = (label: string, value: number | string | null, unit: Fact['unit']): Fact => ({ label, value, unit });

const QUALITY_RANK: Record<Quality, number> = { complete: 0, estimated: 1, partial: 2, unknown: 3 };

/** Calidad, base, origen y desconocidos de las áreas que usa una herramienta (la peor calidad manda). */
function describe(snap: FinancialContext, areas: string[]): Pick<ToolResult, 'quality' | 'basis' | 'origin' | 'unknowns' | 'asOf' | 'currency'> {
  const items = snap.index.filter((item: ContextItem) => areas.includes(item.area));
  let quality: Quality = 'complete';
  const origin = new Set<Origin>();
  const unknowns = new Set<string>();
  const bases = new Set<Basis>();
  for (const item of items) {
    if (QUALITY_RANK[item.quality] > QUALITY_RANK[quality]) quality = item.quality;
    item.origin.forEach((value) => origin.add(value));
    item.unknowns.forEach((value) => unknowns.add(untrusted(value, 160)));
    bases.add(item.basis);
  }
  const basis: Basis = bases.size === 1 ? [...bases][0] : bases.size ? 'mixed' : 'confirmed';
  return { asOf: snap.meta.asOf, currency: 'EUR', quality: items.length ? quality : 'unknown', basis, origin: [...origin], unknowns: [...unknowns].slice(0, 8) };
}

const MONTH = { type: 'string' as const, maxLength: 7, description: 'Mes YYYY-MM (opcional; por defecto el actual).' };
const TOP = (max: number) => ({ type: 'integer' as const, minimum: 1, maximum: max, description: `Cuántas filas (1–${max}).` });

function validMonth(value: unknown, today: string): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new ToolArgError('Mes no válido (YYYY-MM).');
  if (value > today.slice(0, 7)) throw new ToolArgError('No hay datos registrados de meses futuros; usa «upcoming» para lo previsto.');
  return value;
}

export class ToolArgError extends Error {}

function spec(name: string, description: string, properties: AiToolSpec['parameters']['properties'] = {}, required: string[] = []): AiToolSpec {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}

const TOOLS: ToolDefinition[] = [
  {
    spec: spec('overview', 'Estado de las 16 áreas del contexto financiero: calidad del dato, antigüedad y qué falta. Úsala si no sabes qué consultar o para avisar de lagunas.'),
    areas: [],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const items = snap.index.filter((item) => ctx.includeShared || item.area !== 'shared');
      return {
        tool: 'overview', title: 'Estado de tus datos', asOf: snap.meta.asOf, currency: 'EUR', quality: 'complete', basis: 'mixed', origin: ['derived'],
        unknowns: snap.coverage.missing.map((item) => untrusted(item, 160)).slice(0, 8),
        facts: [
          fact('Áreas completas', items.filter((item) => item.quality === 'complete').length, 'count'),
          fact('Áreas parciales o estimadas', items.filter((item) => item.quality === 'partial' || item.quality === 'estimated').length, 'count'),
          fact('Áreas sin datos', items.filter((item) => item.quality === 'unknown').length, 'count'),
        ],
        rows: items.map((item) => ({ area: item.area, quality: item.quality, basis: item.basis, ageDays: item.ageDays })),
      };
    },
  },
  {
    spec: spec('net_worth', 'Patrimonio neto, activos, pasivos y reparto financiero / no financiero.'),
    areas: ['wealth', 'liabilities', 'concentration'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const view = snap.wealth.view;
      return {
        tool: 'net_worth', title: 'Patrimonio', ...describe(snap, this.areas),
        facts: [
          fact('Patrimonio neto', eur(view.net.eur), 'EUR'),
          fact('Activos', eur(view.assets.eur), 'EUR'),
          fact('Pasivos', eur(view.liabilities.eur), 'EUR'),
          fact('Patrimonio financiero', eur(view.financial.eur), 'EUR'),
          fact('Patrimonio no financiero', eur(view.nonFinancial.eur), 'EUR'),
          fact('Peso de la mayor partida', pct(view.largest?.share), '%'),
        ],
        rows: view.byClass.slices.slice(0, 8).map((slice) => ({ clase: untrusted(slice.label, 60), eur: eur(slice.eur), pct: pct(slice.share) })),
        note: view.net.estimate ? 'Incluye valoraciones estimadas (escritas a mano o antiguas).' : undefined,
      };
    },
  },
  {
    spec: spec('liquidity', 'Dinero disponible, reservado, invertido negociable e ilíquido; reservas para objetivos.'),
    areas: ['liquidity', 'reserves'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const liq = snap.wealth.view.liquidity;
      return {
        tool: 'liquidity', title: 'Liquidez', ...describe(snap, this.areas),
        facts: [
          fact('Efectivo disponible', eur(liq.available.eur), 'EUR'),
          fact('Efectivo reservado', eur(liq.reserved.eur), 'EUR'),
          fact('Inversiones negociables', eur(liq.marketable.eur), 'EUR'),
          fact('Activos ilíquidos', eur(liq.illiquid.eur), 'EUR'),
          fact('Reservado para objetivos', eur(snap.planning.reserves.reservedTotal), 'EUR'),
          fact('Disponible sin asignar', eur(snap.planning.reserves.unassigned), 'EUR'),
        ],
      };
    },
  },
  {
    spec: spec('spending', 'Gasto de un mes por categoría y comparación con el mes anterior.', { month: MONTH, top: TOP(10) }),
    areas: ['expenses'],
    async run(ctx, args, cache) {
      const current = await cache.get(ctx);
      const month = validMonth(args.month, current.meta.asOf);
      const snap = month ? await cache.get(ctx, month) : current;
      const sum = snap.month.summary;
      const cmp = snap.month.comparison;
      const top = Number(args.top ?? 5);
      return {
        tool: 'spending', title: `Gasto de ${sum.month}${sum.complete ? '' : ' (mes en curso)'}`, ...describe(snap, this.areas),
        facts: [
          fact('Gasto', eur(sum.spending), 'EUR'),
          fact('Devoluciones', eur(sum.refunds), 'EUR'),
          fact('Gasto del mes anterior', eur(cmp.previous.spending), 'EUR'),
          fact('Diferencia', eur(cmp.spendingDelta), 'EUR'),
          fact('Comparación', cmp.basis === 'same-days' ? 'mismos días del mes anterior' : 'meses completos', 'text'),
          fact('Movimientos sin cambio a euros', sum.unknown, 'count'),
        ],
        rows: sum.byCategory.slice(0, top).map((row) => ({ categoria: untrusted(row.label, 60), eur: eur(row.eur), pct: pct(row.share), movimientos: row.count })),
      };
    },
  },
  {
    spec: spec('income', 'Ingresos de un mes por categoría, incluidos rendimientos de inversión.', { month: MONTH, top: TOP(10) }),
    areas: ['income'],
    async run(ctx, args, cache) {
      const current = await cache.get(ctx);
      const month = validMonth(args.month, current.meta.asOf);
      const snap = month ? await cache.get(ctx, month) : current;
      const sum = snap.month.summary;
      const top = Number(args.top ?? 5);
      return {
        tool: 'income', title: `Ingresos de ${sum.month}${sum.complete ? '' : ' (mes en curso)'}`, ...describe(snap, this.areas),
        facts: [
          fact('Ingresos', eur(sum.income), 'EUR'),
          fact('Rendimientos de inversión', eur(sum.investmentIncome), 'EUR'),
          fact('Ingresos del mes anterior', eur(snap.month.comparison.previous.income), 'EUR'),
          fact('Diferencia', eur(snap.month.comparison.incomeDelta), 'EUR'),
        ],
        rows: sum.incomeByCategory.slice(0, top).map((row) => ({ categoria: untrusted(row.label, 60), eur: eur(row.eur), pct: pct(row.share) })),
      };
    },
  },
  {
    spec: spec('savings', 'Ahorro y tasa de ahorro del mes, media histórica y capacidad frente a lo comprometido.', { month: MONTH }),
    areas: ['savings'],
    async run(ctx, args, cache) {
      const current = await cache.get(ctx);
      const month = validMonth(args.month, current.meta.asOf);
      const snap = month ? await cache.get(ctx, month) : current;
      const sum = snap.month.summary;
      const cap = snap.planning.capacity;
      return {
        tool: 'savings', title: `Ahorro de ${sum.month}${sum.complete ? '' : ' (mes en curso)'}`, ...describe(snap, this.areas),
        facts: [
          fact('Ahorro', eur(sum.savings), 'EUR'),
          fact('Tasa de ahorro', pct(sum.savingsRate), '%'),
          fact('Ahorro medio mensual (meses completos)', eur(cap.historicAverage), 'EUR'),
          fact('Comprometido al mes en objetivos', eur(cap.committedMonthly), 'EUR'),
          fact('Fijos previstos al mes', eur(cap.fixedMonthly), 'EUR'),
          fact('Capacidad', { unknown: 'sin datos suficientes', comfortable: 'holgada', tight: 'justa', insufficient: 'insuficiente' }[cap.verdict], 'text'),
        ],
      };
    },
  },
  {
    spec: spec('budgets', 'Presupuestos del mes: gastado, restante y si se han superado.', { month: MONTH }),
    areas: ['budgets'],
    async run(ctx, args, cache) {
      const current = await cache.get(ctx);
      const month = validMonth(args.month, current.meta.asOf);
      const snap = month ? await cache.get(ctx, month) : current;
      const rows = snap.month.budgets;
      return {
        tool: 'budgets', title: `Presupuestos de ${snap.month.summary.month}`, ...describe(snap, this.areas),
        facts: [fact('Presupuestos', rows.length, 'count'), fact('Superados', rows.filter((row) => row.over).length, 'count')],
        rows: rows.slice(0, 15).map((row) => ({ categoria: untrusted(row.category, 60), presupuesto: eur(row.amount), gastado: eur(row.spent), restante: eur(row.remaining), usado_pct: pct(row.used), superado: row.over })),
      };
    },
  },
  {
    spec: spec('goals', 'Objetivos de ahorro: progreso, ritmo, fecha prevista y fondos de emergencia.'),
    areas: ['goals'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const goals = snap.planning.goals.filter((goal) => goal.status !== 'archived' && (ctx.includeShared || !goal.shared));
      const STATE: Record<string, string> = { 'no-data': 'sin saldo real', reached: 'conseguido', overdue: 'fuera de plazo', 'on-track': 'a buen ritmo', behind: 'por detrás', 'no-contribution': 'sin aportación', paused: 'en pausa' };
      return {
        tool: 'goals', title: 'Objetivos', ...describe(snap, this.areas),
        facts: [
          fact('Objetivos', goals.length, 'count'),
          fact('A buen ritmo o conseguidos', goals.filter((goal) => goal.progress.state === 'on-track' || goal.progress.state === 'reached').length, 'count'),
          ...snap.planning.emergency.slice(0, 2).map((row) => fact(`Fondo de emergencia «${untrusted(row.name, 40)}»: meses cubiertos`, row.coverageMonths, 'months')),
        ],
        rows: goals.slice(0, 10).map((goal) => ({
          objetivo: untrusted(goal.name, 60), meta: eur(goal.targetAmount), acumulado: eur(goal.progress.accumulated), progreso_pct: pct(goal.progress.pct),
          estado: STATE[goal.progress.state] || goal.progress.state, necesario_al_mes: eur(goal.progress.requiredMonthly), aportacion_al_mes: eur(goal.monthlySavings),
          fecha_objetivo: goal.targetDate, fecha_prevista: goal.progress.projected.date,
        })),
      };
    },
  },
  {
    spec: spec('portfolio', 'Cartera de inversión: valor, resultado, rentas, concentración y exposición por clase y moneda. Sector, región y emisor no se conocen.'),
    areas: ['investments', 'returns', 'concentration'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const inv = snap.investments;
      const t = inv.totals;
      const base = describe(snap, this.areas);
      return {
        tool: 'portfolio', title: 'Cartera', ...base,
        unknowns: [...new Set([...base.unknowns, ...inv.exposure.unknown.map((item) => `${item}: no disponible en Balance`)])],
        facts: [
          fact('Valor de la cartera', eur(t.valueEur), 'EUR'),
          fact('Resultado latente', eur(t.unrealizedEur), 'EUR'),
          fact('Resultado latente', pct(t.unrealizedPct), '%'),
          fact('Resultado realizado', eur(t.realizedEur), 'EUR'),
          fact('Dividendos cobrados', eur(t.dividendsEur), 'EUR'),
          fact('Retenciones', eur(t.withholdingEur), 'EUR'),
          fact('Posiciones abiertas', inv.positions.filter((row) => row.quantity > 0).length, 'count'),
          fact('Peso de la mayor posición', pct(inv.exposure.concentration.top1), '%'),
          fact('Peso de las 5 mayores', pct(inv.exposure.concentration.top5), '%'),
        ],
        rows: [
          ...inv.exposure.byClass.rows.slice(0, 6).map((row) => ({ grupo: 'clase', nombre: untrusted(row.label, 60), eur: eur(row.eur), pct: pct(row.share) })),
          ...inv.exposure.byCurrency.rows.slice(0, 6).map((row) => ({ grupo: 'moneda', nombre: untrusted(row.label, 20), eur: eur(row.eur), pct: pct(row.share) })),
        ],
        note: 'Coste medio del libro (no FIFO fiscal). Rentabilidad económica, no fiscal.',
      };
    },
  },
  {
    spec: spec('positions', 'Posiciones de la cartera ordenadas por valor o por resultado.', { top: TOP(10), sort: { type: 'string', enum: ['value', 'unrealized'], description: 'Orden.' } }),
    areas: ['investments', 'returns'],
    async run(ctx, args, cache) {
      const snap = await cache.get(ctx);
      const total = snap.investments.totals.valueEur;
      const top = Number(args.top ?? 5);
      const list = snap.investments.positions.filter((row) => row.quantity > 0).sort((a, b) => (args.sort === 'unrealized' ? (b.unrealizedPct ?? -Infinity) - (a.unrealizedPct ?? -Infinity) : (b.valueEur ?? -1) - (a.valueEur ?? -1)));
      return {
        tool: 'positions', title: 'Posiciones', ...describe(snap, this.areas),
        facts: [fact('Posiciones abiertas', list.length, 'count')],
        rows: list.slice(0, top).map((row) => ({
          nombre: untrusted(row.name, 60), clase: untrusted(row.assetClass, 30), moneda: untrusted(row.currency, 8), valor: eur(row.valueEur), coste: eur(row.costEur),
          resultado_pct: pct(row.unrealizedPct), peso_pct: row.valueEur != null && total > 0 ? pct(row.valueEur / total) : null,
        })),
      };
    },
  },
  {
    spec: spec('debts', 'Deudas y pasivos por tipo, y bienes financiados.'),
    areas: ['liabilities'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      const view = snap.wealth.view;
      return {
        tool: 'debts', title: 'Deudas', ...describe(snap, this.areas),
        facts: [fact('Pasivos', eur(view.liabilities.eur), 'EUR'), fact('Bienes financiados', view.financed.length, 'count')],
        rows: [
          ...view.liabilitiesByKind.slices.slice(0, 8).map((slice) => ({ tipo: untrusted(slice.label, 60), eur: eur(slice.eur), pct: pct(slice.share) })),
          ...view.financed.slice(0, 5).map((row) => ({ bien: untrusted(row.name, 60), valor: eur(row.valueEur), deuda: eur(row.debtEur), neto: eur(row.netEur) })),
        ],
      };
    },
  },
  {
    spec: spec('upcoming', 'Pagos y cobros previstos o pendientes (fijos, gastos planificados, aportaciones) en los próximos días.', { days: { type: 'integer', minimum: 1, maximum: 93, description: 'Horizonte en días (1–93).' } }),
    areas: ['commitments'],
    async run(ctx, args, cache) {
      const snap = await cache.get(ctx);
      const days = Number(args.days ?? 30);
      const until = new Date(Date.parse(`${snap.meta.asOf}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
      const events = snap.commitments.events.filter((row) => row.date <= until && (row.status === 'expected' || row.status === 'pending') && row.source !== 'goal-target');
      const sum = (dir: 'in' | 'out') => round2(events.filter((row) => row.direction === dir).reduce((acc, row) => acc + row.amount, 0));
      return {
        tool: 'upcoming', title: `Previsto en ${days} días`, ...describe(snap, this.areas),
        facts: [fact('Salidas previstas', sum('out'), 'EUR'), fact('Entradas previstas', sum('in'), 'EUR'), fact('Eventos', events.length, 'count')],
        rows: events.slice(0, 15).map((row) => ({ fecha: row.date, nombre: untrusted(row.name, 60), eur: eur(row.amount), sentido: row.direction === 'in' ? 'entrada' : 'salida', estado: row.status })),
        note: 'Previsión de tus planes: no son movimientos registrados.',
      };
    },
  },
  {
    spec: spec('shared', 'Tu posición en los gastos compartidos (lo que te deben o debes). Nunca datos de otras personas.'),
    areas: ['shared'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      if (!ctx.includeShared) {
        return { tool: 'shared', title: 'Gastos compartidos', asOf: snap.meta.asOf, currency: 'EUR', quality: 'unknown', basis: 'mixed', origin: [], unknowns: ['Excluido por tus ajustes de Inteligencia'], facts: [] };
      }
      return {
        tool: 'shared', title: 'Gastos compartidos (tu parte)', ...describe(snap, this.areas),
        facts: [
          fact('Grupos', snap.shared.groups, 'count'),
          fact('Saldo neto (positivo: te deben)', eur(snap.shared.net), 'EUR'),
          fact('Pagos pendientes de enviar', eur(snap.shared.pendingOut), 'EUR'),
          fact('Pagos pendientes de recibir', eur(snap.shared.pendingIn), 'EUR'),
        ],
      };
    },
  },
  {
    spec: spec('tax_status', 'Lo fiscal que conoce el servidor este año: dividendos y retenciones. Las ganancias FIFO se calculan en el dispositivo.'),
    areas: ['tax'],
    async run(ctx, _args, cache) {
      const snap = await cache.get(ctx);
      return {
        tool: 'tax_status', title: `Fiscalidad ${snap.tax.year} (parcial)`, ...describe(snap, this.areas),
        facts: [fact('Dividendos', eur(snap.tax.dividends), 'EUR'), fact('Retenido', eur(snap.tax.withheld), 'EUR'), fact('Cobros de dividendos', snap.tax.dividendRows, 'count')],
        note: 'Información, no asesoramiento fiscal. El informe de ganancias y pérdidas (FIFO) está en Ajustes › Informe fiscal.',
      };
    },
  },
  {
    spec: spec('simulate', 'Simulación determinista sin efectos: ahorrar más o gastar menos al mes, caída del mercado, amortizar deuda, retirar efectivo o escenarios de un objetivo. No apunta ni cambia nada.', {
      kind: { type: 'string', enum: ['save_more', 'market_drop', 'amortize', 'withdraw', 'goal'], description: 'Tipo de simulación.' },
      amount: { type: 'number', minimum: 0, maximum: 10_000_000, description: 'Importe en euros (al mes en save_more; único en amortize/withdraw; extra en goal).' },
      percent: { type: 'number', minimum: 1, maximum: 90, description: 'Caída en % (market_drop).' },
      goal: { type: 'string', maxLength: 80, description: 'Nombre exacto del objetivo (goal).' },
      annualReturn: { type: 'number', minimum: -50, maximum: 50, description: 'Rentabilidad hipotética anual en % (goal; no garantizada).' },
    }, ['kind']),
    areas: ['savings', 'investments', 'liquidity', 'liabilities', 'goals'],
    async run(ctx, args, cache) {
      const snap = await cache.get(ctx);
      return simulation(snap, args, ctx.includeShared);
    },
  },
];

function simulation(snap: FinancialContext, args: Record<string, unknown>, includeShared: boolean): ToolResult {
  const view = snap.wealth.view;
  const base = (title: string, areas: string[]) => ({ tool: 'simulate', title, ...describe(snap, areas), simulation: true, note: 'Simulación: no cambia nada ni es una recomendación.' });
  const amount = args.amount == null ? null : Number(args.amount);
  switch (args.kind) {
    case 'save_more': {
      if (amount == null || amount <= 0) throw new ToolArgError('Indica el importe al mes.');
      const sum = snap.month.summary;
      const avg = snap.planning.capacity.historicAverage;
      const income = sum.complete && sum.income > 0 ? sum.income : null;
      return {
        ...base(`Ahorrar ${amount} € más al mes`, ['savings']),
        facts: [
          fact('Ahorro adicional en 12 meses', round2(amount * 12), 'EUR'),
          fact('Ahorro medio actual', eur(avg), 'EUR'),
          fact('Ahorro medio con el cambio', avg == null ? null : round2(avg + amount), 'EUR'),
          fact('Tasa de ahorro con el cambio (último mes completo)', income == null ? null : pct((sum.savings + amount) / income), '%'),
        ],
      };
    }
    case 'market_drop': {
      const percent = Number(args.percent);
      if (!(percent >= 1 && percent <= 90)) throw new ToolArgError('Indica la caída en % (1–90).');
      const value = snap.investments.totals.valueEur;
      const marketable = view.liquidity.marketable.eur;
      const loss = marketable == null ? null : round2(marketable * percent / 100);
      return {
        ...base(`Caída del ${percent} % en lo negociable`, ['investments', 'wealth']),
        facts: [
          fact('Inversiones negociables hoy', eur(marketable), 'EUR'),
          fact('Pérdida simulada', loss == null ? null : -loss, 'EUR'),
          fact('Patrimonio neto hoy', eur(view.net.eur), 'EUR'),
          fact('Patrimonio neto tras la caída', view.net.eur == null || loss == null ? null : round2(view.net.eur - loss), 'EUR'),
          fact('Cartera (posiciones) tras la caída', round2(value * (1 - percent / 100)), 'EUR'),
        ],
        note: 'Simulación: misma caída para todo lo negociable; no es una previsión ni una recomendación.',
      };
    }
    case 'amortize':
    case 'withdraw': {
      if (amount == null || amount <= 0) throw new ToolArgError('Indica el importe.');
      const available = view.liquidity.available.eur;
      const emergency = snap.planning.emergency[0];
      const after = available == null ? null : round2(available - amount);
      const facts = [
        fact('Efectivo disponible hoy', eur(available), 'EUR'),
        fact('Efectivo disponible después', after, 'EUR'),
        fact('Meses de gasto esencial cubiertos después', emergency?.essentialMonthly && after != null ? Math.round((after / emergency.essentialMonthly) * 10) / 10 : null, 'months'),
      ];
      if (args.kind === 'amortize') {
        facts.push(fact('Pasivos hoy', eur(view.liabilities.eur), 'EUR'), fact('Pasivos después', view.liabilities.eur == null ? null : round2(Math.max(0, view.liabilities.eur - amount)), 'EUR'));
      }
      const result = { ...base(args.kind === 'amortize' ? `Amortizar ${amount} €` : `Retirar ${amount} €`, ['liquidity', 'liabilities']), facts };
      if (after != null && after < 0) result.unknowns = [...result.unknowns, 'El importe supera el efectivo disponible'];
      return result;
    }
    case 'goal': {
      const name = typeof args.goal === 'string' ? args.goal.trim().toLocaleLowerCase('es') : '';
      const goal = snap.planning.goals.find((row) => row.name.trim().toLocaleLowerCase('es') === name && (includeShared || !row.shared));
      if (!goal) throw new ToolArgError('No hay ningún objetivo con ese nombre. Consulta «goals» para ver los nombres.');
      if (goal.progress.remaining == null) {
        return { ...base(`Escenarios de «${untrusted(goal.name, 60)}»`, ['goals']), quality: 'unknown', unknowns: ['El objetivo no tiene saldo real: no se puede simular'], facts: [] };
      }
      const annual = args.annualReturn == null ? null : Number(args.annualReturn) / 100;
      const rows = scenarios({ remaining: goal.progress.remaining, today: snap.meta.asOf, monthly: goal.monthlySavings, targetDate: goal.targetDate, deltaMonthly: 100, extra: amount ?? 0, annualReturn: annual });
      return {
        ...base(`Escenarios de «${untrusted(goal.name, 60)}»`, ['goals']),
        facts: [fact('Falta', eur(goal.progress.remaining), 'EUR'), fact('Aportación actual al mes', eur(goal.monthlySavings), 'EUR')],
        rows: rows.map((row) => ({ escenario: row.label, al_mes: row.monthly, fecha_fin: row.finishDate, meses: row.finishMonths, necesario_al_mes: eur(row.requiredMonthly), meses_vs_actual: row.monthsVsCurrent })),
      };
    }
    default:
      throw new ToolArgError('Tipo de simulación no válido.');
  }
}

export const TOOL_NAMES = TOOLS.map((tool) => tool.spec.name);

export function toolSpecs(names?: string[]): AiToolSpec[] {
  return TOOLS.filter((tool) => !names || names.includes(tool.spec.name)).map((tool) => tool.spec);
}

export interface ToolOutcome {
  ok: boolean;
  result?: ToolResult;
  error?: string;
}

/**
 * Ejecuta una herramienta pedida por el modelo. El nombre y los argumentos llegan del modelo y se tratan como no
 * confiables: herramienta desconocida o argumentos fuera de esquema = error devuelto al modelo, sin ejecutar nada.
 */
export async function runTool(ctx: ToolContext, name: string, args: unknown, cache = new SnapshotCache()): Promise<ToolOutcome> {
  const tool = TOOLS.find((item) => item.spec.name === name);
  if (!tool) return { ok: false, error: 'Herramienta no disponible.' };
  const input = args == null ? {} : args;
  const problems = schemaProblems(input, tool.spec.parameters);
  if (problems.length) return { ok: false, error: `Argumentos no válidos: ${problems.slice(0, 3).join('; ')}` };
  try {
    return { ok: true, result: await tool.run(ctx, input as Record<string, unknown>, cache) };
  } catch (error) {
    if (error instanceof ToolArgError) return { ok: false, error: error.message };
    return { ok: false, error: 'No se pudieron leer tus datos ahora mismo.' };
  }
}

export { SnapshotCache };
