/**
 * MACROFASE 08 (O) — Modelo de negocio: ingresos, impuestos, comisiones, costes, margen de contribución, resultado
 * operativo y punto de equilibrio por escenario. Puro. TODO lo que no sea un precio público con fuente es una
 * HIPÓTESIS editable (ASSUMPTIONS): sirve para decidir precios, no es una previsión ni un presupuesto.
 *
 * Diferencias que se respetan:
 *   - Registrados ≠ activos ≠ de pago. La conversión se aplica a los activos.
 *   - Margen bruto (ingreso neto − coste directo del servicio) ≠ margen de contribución (− también comisiones,
 *     reembolsos y soporte) ≠ resultado (− costes fijos).
 *   - Costes conocidos (factura o captura del propietario) ≠ estimados.
 * Reutiliza el coste de IA por perfil de M05 (ai/economics.ts) con los precios del catálogo de modelos.
 */
import { CATALOG_DATA } from '../ai/catalog.js';
import { featureCosts, INTENSITIES, profileMonthlyUsd } from '../ai/economics.js';

export interface Channel { key: 'web' | 'ios' | 'android'; share: number; storePct: number }

export interface Assumptions {
  day: string;
  usdToEur: number;
  vatRate: number;
  /** Proporción de usuarios registrados que usan la app en un mes. */
  activeRate: number;
  /** Reparto de los de pago entre Plus e Intelligence. */
  plusShare: number;
  /** Proporción de suscripciones anuales y descuento del anual (meses pagados por año). */
  annualShare: number;
  annualMonthsPaid: number;
  /** Comisión del procesador web: % + fijo por cobro (más el % de facturación recurrente). */
  webPct: number;
  webFixedEur: number;
  webBillingPct: number;
  /** Canales de venta y comisión de tienda (sobre el precio sin IVA). */
  channels: Channel[];
  refundRate: number;
  /** IA: intensidad de uso de los usuarios Intelligence y tope mensual (USD). */
  aiIntensity: keyof typeof INTENSITIES;
  aiCapUsd: number;
  aiMultiplier: number;
  /** Coste variable de infraestructura por usuario activo (€/mes): CPU, transferencia, consultas. */
  infraPerActiveEur: number;
  storageMbPerUser: number;
  storageEurPerGb: number;
  supportMinutesPaying: number;
  supportMinutesFree: number;
  supportEurPerHour: number;
  /** Costes fijos al mes (€). */
  fixed: { label: string; eur: number; known: boolean }[];
  /** Escalones de infraestructura fija: por encima de N usuarios activos, multiplicador del coste fijo de infraestructura. */
  infraSteps: { above: number; factor: number }[];
  marketDataEur: number;
}

/**
 * Supuestos de partida. Fuentes en BALANCE_M08_MODELO_NEGOCIO.md. Conocidos: IVA 21 % (AEAT), comisiones de
 * Stripe (stripe.com/es/pricing, 2026-12-03), Apple UE 15 % (Small Business Program / suscripciones tras el primer
 * año, developer.apple.com, en vigor 2026-10-01), Google Play EEE 10 % + 5 % facturación (support.google.com,
 * desde 2026-06-30), EC2 ≈ 7,60 $/mes (captura del propietario). Lo demás: hipótesis.
 */
export const ASSUMPTIONS: Assumptions = {
  day: '2026-12-03',
  usdToEur: 0.92,
  vatRate: 0.21,
  activeRate: 0.4,
  plusShare: 0.6,
  annualShare: 0.3,
  annualMonthsPaid: 10,
  webPct: 0.015,
  webFixedEur: 0.25,
  webBillingPct: 0.007,
  channels: [
    { key: 'web', share: 0.7, storePct: 0 },
    { key: 'ios', share: 0.2, storePct: 0.15 },
    { key: 'android', share: 0.1, storePct: 0.15 },
  ],
  refundRate: 0.02,
  aiIntensity: 'media',
  aiCapUsd: 2.5,
  aiMultiplier: 1,
  infraPerActiveEur: 0.01,
  storageMbPerUser: 25,
  storageEurPerGb: 0.25,
  // Soporte atendido por el propietario valorado a 30 €/h: 2 min al mes por usuario de pago y 6 s por gratuito
  // activo (unas 10 consultas de 6 min por cada 1.000 activos). Supuesto: ver la sensibilidad «Soporte ×3».
  supportMinutesPaying: 2,
  supportMinutesFree: 0.1,
  supportEurPerHour: 30,
  fixed: [
    { label: 'Servidor (EC2, captura del propietario: ≈ 7,60 $/mes)', eur: 7.0, known: true },
    { label: 'Base de datos (MongoDB Atlas; factura pendiente; Flex 8–30 $/mes publicado)', eur: 28, known: false },
    { label: 'Web (Vercel Pro 20 $/mes: el plan Hobby no admite uso comercial)', eur: 18.4, known: false },
    { label: 'Copias de seguridad y monitorización', eur: 10, known: false },
    { label: 'Dominio y correo', eur: 5, known: false },
    { label: 'Mantenimiento y herramientas', eur: 10, known: false },
  ],
  infraSteps: [{ above: 2_000, factor: 2 }, { above: 10_000, factor: 4 }, { above: 25_000, factor: 8 }],
  marketDataEur: 132,
};

export interface Prices { plus: number; intelligence: number }
export const PRICE_GRID = { plus: [3.99, 4.99, 5.99, 7.99], intelligence: [8.99, 9.99, 11.99, 14.99] };
export const BASE_PRICES: Prices = { plus: 5.99, intelligence: 11.99 };

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Coste de IA al mes por usuario Intelligence (USD), con el tope del plan, según la intensidad. */
export function aiCostPerIntelligenceUsd(a: Assumptions): number {
  const costs = featureCosts(CATALOG_DATA, a.day, 'router-cache');
  const perProfile = profileMonthlyUsd(costs);
  const mix = INTENSITIES[a.aiIntensity];
  const usd = Object.entries(mix).reduce((sum, [profile, share]) => sum + share * Math.min(a.aiCapUsd, (perProfile[profile] ?? 0) * a.aiMultiplier), 0);
  return usd;
}

export interface ScenarioResult {
  registered: number;
  active: number;
  paying: number;
  plus: number;
  intelligence: number;
  grossEur: number;
  vatEur: number;
  netOfVatEur: number;
  storeEur: number;
  processorEur: number;
  refundsEur: number;
  netRevenueEur: number;
  cogsEur: { ai: number; infra: number; storage: number };
  grossMarginEur: number;
  supportEur: number;
  contributionEur: number;
  fixedEur: number;
  operatingEur: number;
  /** Usuarios de pago necesarios para cubrir el fijo con la contribución media por usuario de pago. */
  breakEvenPaying: number | null;
  contributionPerPayingEur: number;
  costPerActiveEur: number;
  costPerPayingEur: number;
  marginByPlan: { plus: number; intelligence: number };
}

/** Precio efectivo mensual (IVA incluido) mezclando mensual y anual. */
function effectiveMonthly(price: number, a: Assumptions): number {
  return price * ((1 - a.annualShare) + a.annualShare * (a.annualMonthsPaid / 12));
}

export function scenario(registered: number, conversion: number, prices: Prices = BASE_PRICES, a: Assumptions = ASSUMPTIONS): ScenarioResult {
  const active = Math.round(registered * a.activeRate);
  const paying = Math.round(active * conversion);
  const plus = Math.round(paying * a.plusShare);
  const intelligence = paying - plus;
  const perPlan = (count: number, price: number) => {
    const gross = count * effectiveMonthly(price, a);
    const net = gross / (1 + a.vatRate);
    const vat = gross - net;
    const web = a.channels.find((c) => c.key === 'web')!.share;
    const store = a.channels.filter((c) => c.key !== 'web').reduce((s, c) => s + net * c.share * c.storePct, 0);
    // Cobros web al mes: mensuales cada mes; anuales, uno de cada doce.
    const charges = count * web * ((1 - a.annualShare) + a.annualShare / 12);
    const processor = gross * web * (a.webPct + a.webBillingPct) + charges * a.webFixedEur;
    const refunds = net * a.refundRate;
    return { gross, vat, net, store, processor, refunds, netRevenue: net - store - processor - refunds };
  };
  const p = perPlan(plus, prices.plus);
  const i = perPlan(intelligence, prices.intelligence);
  const aiEur = intelligence * aiCostPerIntelligenceUsd(a) * a.usdToEur;
  const infraVar = active * a.infraPerActiveEur;
  const storage = (registered * a.storageMbPerUser / 1024) * a.storageEurPerGb;
  const support = (paying * a.supportMinutesPaying + (active - paying) * a.supportMinutesFree) / 60 * a.supportEurPerHour;
  const step = a.infraSteps.filter((s) => active > s.above).reduce((f, s) => Math.max(f, s.factor), 1);
  const infraFixed = a.fixed.slice(0, 2).reduce((s, f) => s + f.eur, 0) * step + a.fixed.slice(2).reduce((s, f) => s + f.eur, 0);
  const fixed = infraFixed + a.marketDataEur;
  const netRevenue = p.netRevenue + i.netRevenue;
  const cogs = { ai: aiEur, infra: infraVar, storage };
  const grossMargin = (p.net + i.net) - (aiEur + infraVar + storage);
  const contribution = netRevenue - (aiEur + infraVar + storage) - support;
  const contributionPerPaying = paying ? contribution / paying : 0;
  // Margen por plan: ingreso neto del plan − su coste variable propio (IA solo en Intelligence) − su soporte.
  const supportPerPaying = a.supportMinutesPaying / 60 * a.supportEurPerHour;
  const marginByPlan = {
    plus: plus ? (p.netRevenue - plus * supportPerPaying) / plus : 0,
    intelligence: intelligence ? (i.netRevenue - aiEur - intelligence * supportPerPaying) / intelligence : 0,
  };
  const totalCost = fixed + aiEur + infraVar + storage + support;
  return {
    registered, active, paying, plus, intelligence,
    grossEur: round2(p.gross + i.gross), vatEur: round2(p.vat + i.vat), netOfVatEur: round2(p.net + i.net), storeEur: round2(p.store + i.store),
    processorEur: round2(p.processor + i.processor), refundsEur: round2(p.refunds + i.refunds), netRevenueEur: round2(netRevenue),
    cogsEur: { ai: round2(aiEur), infra: round2(infraVar), storage: round2(storage) }, grossMarginEur: round2(grossMargin), supportEur: round2(support),
    contributionEur: round2(contribution), fixedEur: round2(fixed), operatingEur: round2(contribution - fixed),
    breakEvenPaying: contributionPerPaying > 0 ? Math.ceil(fixed / contributionPerPaying) : null,
    contributionPerPayingEur: round2(contributionPerPaying),
    costPerActiveEur: active ? round2(totalCost / active) : 0,
    costPerPayingEur: paying ? round2(totalCost / paying) : 0,
    marginByPlan: { plus: round2(marginByPlan.plus), intelligence: round2(marginByPlan.intelligence) },
  };
}

export const USER_STEPS = [100, 500, 1_000, 5_000, 10_000, 50_000];
export const CONVERSIONS = [0.02, 0.05, 0.1, 0.2];

/** Sensibilidad sobre un escenario de referencia. */
export function sensitivity(registered = 5_000, conversion = 0.05, prices: Prices = BASE_PRICES, a: Assumptions = ASSUMPTIONS) {
  const base = scenario(registered, conversion, prices, a);
  const cases: [string, Assumptions, number][] = [
    ['La IA cuesta el doble', { ...a, aiMultiplier: 2 }, conversion],
    ['La IA cuesta el doble y el tope sube a 5 $', { ...a, aiMultiplier: 2, aiCapUsd: 5 }, conversion],
    ['Más usuarios gratuitos activos (60 % en vez de 40 %), misma cifra de pago', { ...a, activeRate: 0.6 }, conversion * (0.4 / 0.6)],
    ['La conversión baja a la mitad', a, conversion / 2],
    ['Los datos de mercado cuestan el doble', { ...a, marketDataEur: a.marketDataEur * 2 }, conversion],
    ['La mitad de las altas por tiendas móviles', { ...a, channels: [{ key: 'web', share: 0.5, storePct: 0 }, { key: 'ios', share: 0.3, storePct: 0.15 }, { key: 'android', share: 0.2, storePct: 0.15 }] }, conversion],
    ['Comisión estándar de App Store en la UE (26 %, sin programa para pequeñas empresas)', { ...a, channels: a.channels.map((c) => (c.key === 'web' ? c : { ...c, storePct: c.key === 'ios' ? 0.26 : 0.15 })) }, conversion],
    ['Reembolsos al 6 %', { ...a, refundRate: 0.06 }, conversion],
    ['Soporte ×3 (más consultas por usuario)', { ...a, supportMinutesPaying: a.supportMinutesPaying * 3, supportMinutesFree: a.supportMinutesFree * 3 }, conversion],
    ['El almacenamiento por usuario se multiplica por 10', { ...a, storageMbPerUser: a.storageMbPerUser * 10 }, conversion],
    ['Más actividad por usuario (IA alta, soporte ×2, infraestructura ×2)', { ...a, aiIntensity: 'alta', supportMinutesPaying: a.supportMinutesPaying * 2, supportMinutesFree: a.supportMinutesFree * 2, infraPerActiveEur: a.infraPerActiveEur * 2 }, conversion],
  ];
  return { base, cases: cases.map(([label, assumptions, conv]) => ({ label, result: scenario(registered, conv, prices, assumptions) })) };
}

/** Referencia para M06.1: el mismo escenario cambiando solo el coste fijo de infraestructura. */
export function infrastructureReference(registered: number, conversion: number, options: { label: string; infraEur: number; note: string }[], a: Assumptions = ASSUMPTIONS) {
  return options.map((option) => {
    const fixed = [{ label: option.label, eur: option.infraEur, known: false }, { label: '—', eur: 0, known: false }, ...a.fixed.slice(2)];
    return { ...option, result: scenario(registered, conversion, BASE_PRICES, { ...a, fixed }) };
  });
}
