/**
 * MACROFASE 08 (I.1/I.5) — Cuadro de mando comercial con datos reales de Balance. Puro.
 * Distingue siempre lo real de lo simulado: las suscripciones y facturas de prueba (sandbox) no suman ingresos
 * reales, y los costes estimados nunca se presentan como factura.
 */
import { catalogVersion, priceOf, type Interval, type Tier } from './catalog.js';
import { statusAt, type SubscriptionState } from './subscription.js';

export interface CostRow { category: string; provider: string; amount: number; currency: 'EUR' | 'USD'; kind: 'invoice' | 'manual' | 'estimate' }

export interface BusinessInput {
  now: Date;
  registered: number;
  active30: number;
  subscriptions: (Pick<SubscriptionState, 'state' | 'tier' | 'interval' | 'provider' | 'catalogVersion' | 'periodEnd' | 'graceUntil' | 'cancelAtPeriodEnd' | 'trialEnd'> & { grants?: number })[];
  /** Facturas del último mes (céntimos). */
  invoices: { amountCents: number; kind: 'charge' | 'refund'; test: boolean }[];
  costs: CostRow[];
  aiUsdMonth: number;
  usdToEur: number;
  vatRate: number;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export function businessSnapshot(input: BusinessInput) {
  const count = { free: 0, plus: 0, intelligence: 0, trials: 0, pastDue: 0, cancelling: 0, real: 0, test: 0 };
  let mrrRealCents = 0;
  let mrrTestCents = 0;
  const byPlan: Record<Tier, { subs: number; mrrCents: number }> = { free: { subs: 0, mrrCents: 0 }, plus: { subs: 0, mrrCents: 0 }, intelligence: { subs: 0, mrrCents: 0 } };
  for (const sub of input.subscriptions) {
    const status = statusAt(sub as SubscriptionState, input.now);
    const paying = ['trialing', 'active', 'past_due', 'grace', 'cancelled'].includes(status);
    if (!paying) continue;
    const test = sub.provider === 'sandbox';
    if (test) count.test += 1;
    else count.real += 1;
    count[sub.tier] += 1;
    if (status === 'trialing') count.trials += 1;
    if (status === 'past_due' || status === 'grace') count.pastDue += 1;
    if (sub.cancelAtPeriodEnd) count.cancelling += 1;
    if (status === 'trialing' || !sub.interval) continue;
    const price = priceOf(sub.tier, sub.interval as Interval, catalogVersion(sub.catalogVersion));
    const monthly = price ? (sub.interval === 'year' ? price.amountCents / 12 : price.amountCents) : 0;
    if (test) mrrTestCents += monthly;
    else {
      mrrRealCents += monthly;
      byPlan[sub.tier].subs += 1;
      byPlan[sub.tier].mrrCents += monthly;
    }
  }
  count.free = Math.max(0, input.registered - count.plus - count.intelligence);
  const realInvoices = input.invoices.filter((i) => !i.test);
  const charged = realInvoices.filter((i) => i.kind === 'charge').reduce((s, i) => s + i.amountCents, 0) / 100;
  const refunded = realInvoices.filter((i) => i.kind === 'refund').reduce((s, i) => s + i.amountCents, 0) / 100;
  const toEur = (row: CostRow) => (row.currency === 'USD' ? row.amount * input.usdToEur : row.amount);
  const costs = {
    invoice: round2(input.costs.filter((c) => c.kind === 'invoice').reduce((s, c) => s + toEur(c), 0)),
    manual: round2(input.costs.filter((c) => c.kind === 'manual').reduce((s, c) => s + toEur(c), 0)),
    estimate: round2(input.costs.filter((c) => c.kind === 'estimate').reduce((s, c) => s + toEur(c), 0)),
  };
  const knownCost = costs.invoice + costs.manual;
  const aiEur = round2(input.aiUsdMonth * input.usdToEur);
  const mrrNet = mrrRealCents / 100 / (1 + input.vatRate);
  const totalCost = knownCost + costs.estimate;
  const payingReal = byPlan.plus.subs + byPlan.intelligence.subs;
  return {
    users: { registered: input.registered, active30: input.active30, free: count.free, plus: count.plus, intelligence: count.intelligence, trials: count.trials, pastDue: count.pastDue, cancelling: count.cancelling },
    subscriptions: { real: count.real, test: count.test },
    revenue: {
      mrrGrossEur: round2(mrrRealCents / 100),
      mrrNetOfVatEur: round2(mrrNet),
      mrrTestEur: round2(mrrTestCents / 100),
      last30ChargedEur: round2(charged),
      last30RefundedEur: round2(refunded),
      byPlan: { plus: round2(byPlan.plus.mrrCents / 100), intelligence: round2(byPlan.intelligence.mrrCents / 100) },
      note: 'MRR real: solo suscripciones de proveedores reales (hoy ninguna). Las de prueba se muestran aparte y no suman.',
    },
    costs: { ...costs, aiUsageEur: aiEur, totalEur: round2(totalCost), note: 'Factura y manual son costes apuntados; las estimaciones no son facturas.' },
    unit: {
      costPerActiveEur: input.active30 ? round2(totalCost / input.active30) : null,
      costPerPayingEur: payingReal ? round2(totalCost / payingReal) : null,
    },
    margin: {
      globalEur: round2(mrrNet - totalCost),
      plusEur: round2(byPlan.plus.mrrCents / 100 / (1 + input.vatRate)),
      intelligenceEur: round2(byPlan.intelligence.mrrCents / 100 / (1 + input.vatRate) - aiEur),
      breakEvenPaying: payingReal && mrrNet > 0 ? Math.ceil(totalCost / (mrrNet / payingReal)) : null,
    },
  };
}
