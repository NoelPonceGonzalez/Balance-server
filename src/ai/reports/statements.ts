/**
 * MACROFASE 05 (H) — Resumen determinista de un informe: frases cortas, cada una apoyada en cifras del propio informe
 * (ids). Sin IA, sin juicios sobre la persona, sin recomendaciones reguladas. Si falta el dato, no hay frase.
 */
import type { ReportContent, ReportFact, ReportStatement } from './types.js';

/** 1234,5 → «1.234,50 €»; ≥ 100 sin decimales. Agrupa siempre los miles (como la app). */
export function euros(value: number): string {
  const abs = Math.abs(value);
  const decimals = abs >= 100 ? 0 : 2;
  const [int, frac] = abs.toFixed(decimals).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${value < 0 ? '−' : ''}${grouped}${frac ? `,${frac}` : ''} €`;
}

export function percent(value: number): string {
  return `${String(Math.round(Math.abs(value) * 10) / 10).replace('.', ',')} %`;
}

const num = (row: ReportFact | undefined): number | null => (row && typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null);

export function statementsOf(report: ReportContent): ReportStatement[] {
  const facts = new Map(report.sections.flatMap((section) => section.facts.map((row) => [row.id, row] as const)));
  const statusOf = (id: string) => report.sections.find((section) => section.id === id)?.status;
  const out: ReportStatement[] = [];
  const add = (id: string, text: string, ids: string[], tone: ReportStatement['tone'] = 'neutral') => out.push({ id, text, facts: ids, tone });
  const compareLabel = report.period.partial ? 'los mismos días del periodo anterior' : 'el periodo anterior';

  if (report.kind !== 'investments') {
    if (statusOf('summary') === 'empty') {
      add('empty', 'No hay movimientos registrados en este periodo.', []);
    } else {
      const spending = facts.get('summary.spending');
      const s = num(spending);
      const prev = spending?.previous ?? null;
      if (s != null && prev != null && prev > 0) {
        const change = ((s - prev) / prev) * 100;
        if (Math.abs(change) < 3) add('spending', `El gasto fue de ${euros(s)}, parecido al de ${compareLabel}.`, ['summary.spending']);
        else add('spending', `El gasto fue de ${euros(s)}, un ${percent(change)} ${change > 0 ? 'más' : 'menos'} que en ${compareLabel}.`, ['summary.spending'], change >= 10 ? 'attention' : change <= -10 ? 'positive' : 'neutral');
      } else if (s != null) {
        add('spending', `El gasto fue de ${euros(s)}.`, ['summary.spending']);
      }
      const savings = num(facts.get('summary.savings'));
      const rate = num(facts.get('summary.savingsRate'));
      const income = num(facts.get('summary.income'));
      if (savings != null && income != null && income > 0) {
        if (savings >= 0) add('savings', `Ahorraste ${euros(savings)}${rate != null ? ` (el ${percent(rate)} de tus ingresos)` : ''}.`, ['summary.savings', ...(rate != null ? ['summary.savingsRate'] : [])], 'positive');
        else add('savings', `Gastaste ${euros(-savings)} más de lo que ingresaste.`, ['summary.savings'], 'attention');
      } else if (income === 0 && savings != null && savings < 0) {
        add('savings', 'No hay ingresos registrados en el periodo.', ['summary.income'], 'neutral');
      }
      const top = facts.get('categories.top');
      const topEur = num(facts.get('categories.topEur'));
      if (top && typeof top.value === 'string' && topEur != null && topEur > 0) add('top-category', `La categoría con más gasto fue ${top.value} (${euros(topEur)}).`, ['categories.top', 'categories.topEur']);
      const over = num(facts.get('budgets.over'));
      const count = num(facts.get('budgets.count'));
      if (over != null && count != null && count > 0) {
        if (over > 0) add('budgets', `${over === 1 ? 'Se superó 1 presupuesto' : `Se superaron ${over} presupuestos`} (${euros(num(facts.get('budgets.overBy')) ?? 0)} en total).`, ['budgets.over', 'budgets.overBy'], 'attention');
        else add('budgets', `Ningún presupuesto superado (${count} activos).`, ['budgets.over', 'budgets.count'], 'positive');
      }
      const extra = num(facts.get('extraordinary.expenses'));
      if (extra != null && extra > 0) add('extraordinary', `Hubo gastos extraordinarios por ${euros(extra)}.`, ['extraordinary.expenses']);
      const recurring = num(facts.get('recurring.charged'));
      if (recurring != null && recurring > 0) add('recurring', `Los pagos recurrentes sumaron ${euros(recurring)} en el periodo.`, ['recurring.charged']);
    }
  }
  const start = num(facts.get('wealth.start'));
  const end = num(facts.get('wealth.end'));
  const change = num(facts.get('wealth.change'));
  if (start != null && end != null && change != null) {
    add('wealth', `Tu patrimonio neto pasó de ${euros(start)} a ${euros(end)} (${change >= 0 ? '+' : ''}${euros(change)}), incluidas las variaciones de valor.`, ['wealth.start', 'wealth.end', 'wealth.change']);
  }
  if (report.kind === 'investments') {
    const value = num(facts.get('portfolio.value'));
    if (value != null) add('portfolio', `Tu cartera vale ${euros(value)} a fecha de generación.`, ['portfolio.value']);
    const twr = num(facts.get('performance.twr'));
    if (twr != null) add('twr', `La rentabilidad ponderada por tiempo del periodo fue del ${twr < 0 ? '−' : ''}${percent(twr)}${facts.get('performance.twr')?.basis === 'estimate' ? ' (estimada)' : ''}.`, ['performance.twr']);
    const top1 = num(facts.get('allocation.top1'));
    if (top1 != null && top1 >= 40) add('concentration', `La mayor posición es el ${percent(top1)} de la cartera.`, ['allocation.top1'], 'attention');
  }
  const upcoming = num(facts.get('upcoming.out'));
  if (upcoming != null && upcoming > 0) add('upcoming', `Hay previstos ${euros(upcoming)} de salidas en los próximos días.`, ['upcoming.out']);
  const unknown = num(facts.get('quality.unknown'));
  if (unknown != null && unknown > 0) add('quality', `${unknown === 1 ? '1 movimiento no tiene' : `${unknown} movimientos no tienen`} cambio a euros y no cuenta${unknown === 1 ? '' : 'n'}.`, ['quality.unknown'], 'attention');
  return out.slice(0, 8);
}
