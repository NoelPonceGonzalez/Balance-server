/**
 * MACROFASE 08 (B/I.3) — Catálogo comercial versionado: planes, precios provisionales y matriz única de
 * funcionalidades. Puro: no lee la base ni el entorno. Es la única fuente de verdad de «qué incluye cada plan»;
 * el resto del código pregunta a `access.ts` y nunca compara nombres de plan a mano.
 *
 * Los precios son HIPÓTESIS (decisión del propietario pendiente). No se cobra nada: ver `gates.ts`.
 * Una versión publicada no se modifica: los cambios se hacen añadiendo una versión nueva, y quien contrató con una
 * versión anterior la conserva hasta que se le aplique un cambio con un proceso explícito (I.3).
 */

export const TIERS = ['free', 'plus', 'intelligence'] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_RANK: Record<Tier, number> = { free: 0, plus: 1, intelligence: 2 };

export const INTERVALS = ['month', 'year'] as const;
export type Interval = (typeof INTERVALS)[number];

/** Cómo se trata una funcionalidad en un plan. */
export type Access =
  | { kind: 'included' }
  | { kind: 'limit'; quantity: number; unit: string }
  | { kind: 'not-included' };

/** Estado global de la funcionalidad, con independencia del plan. */
export type FeatureStatus = 'available' | 'experimental' | 'disabled' | 'pending-license' | 'pending-legal';

/**
 * Dónde se puede hacer cumplir. `server`: el servidor la bloquea si el modo de cumplimiento está activo.
 * `client`: se calcula en el dispositivo con datos que ya son del usuario; solo se puede presentar, no impedir.
 * `none`: siempre disponible (núcleo gratuito).
 */
export type Enforcement = 'server' | 'client' | 'none';

export interface FeatureRow {
  key: string;
  label: string;
  group: 'Tu dinero' | 'Inversiones' | 'Planes' | 'Informes y fiscalidad' | 'Automatización' | 'Inteligencia' | 'Datos y seguridad';
  free: Access;
  plus: Access;
  intelligence: Access;
  status: FeatureStatus;
  enforcement: Enforcement;
  /** Tiene un coste operativo real por uso (cómputo, almacenamiento, proveedor). */
  costDriver: boolean;
  note?: string;
}

const IN: Access = { kind: 'included' };
const NO: Access = { kind: 'not-included' };
const all = { free: IN, plus: IN, intelligence: IN };
const plusUp = { free: NO, plus: IN, intelligence: IN };
const aiOnly = { free: NO, plus: NO, intelligence: IN };

/**
 * Matriz única. El núcleo gratuito es una aplicación completa: libro, cuentas, carteras, inversiones, mercado,
 * avisos tradicionales, planes (también compartidos), captura local, importación CSV, presupuestos, exportación y
 * seguridad. Ninguna restricción comercial impide ver, corregir, exportar o borrar los datos propios.
 */
export const FEATURES: FeatureRow[] = [
  { key: 'core.accounts', label: 'Cuentas, saldos y carteras', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.movements', label: 'Movimientos, entrada rápida y transferencias', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.wealth', label: 'Patrimonio neto, bienes y deudas', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.budgets', label: 'Presupuestos, fijos y calendario', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.capture-local', label: 'Captura de tiques y pantallas en el dispositivo', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false, note: 'El reconocimiento se hace en el dispositivo; sin coste de servidor.' },
  { key: 'core.import-csv', label: 'Importar extractos CSV con revisión', group: 'Tu dinero', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.investments', label: 'Seguimiento de inversiones (coste, resultado, XIRR)', group: 'Inversiones', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.market', label: 'Mercado y cotizaciones', group: 'Inversiones', ...all, status: 'pending-license', enforcement: 'none', costDriver: true, note: 'Las fuentes de datos actuales no tienen licencia comercial confirmada (B045).' },
  { key: 'core.alerts', label: 'Avisos de precio, de planes y de movimientos', group: 'Inversiones', ...all, status: 'available', enforcement: 'none', costDriver: true, note: 'Avisos tradicionales: gratuitos, rápidos y personalizados. No son una función de pago.' },
  { key: 'core.plans', label: 'Planes de ahorro y objetivos', group: 'Planes', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.shared-plans', label: 'Planes y gastos compartidos', group: 'Planes', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.reports-monthly', label: 'Resumen del mes', group: 'Informes y fiscalidad', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.tax-summary', label: 'Resumen fiscal del año en pantalla', group: 'Informes y fiscalidad', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'core.export', label: 'Exportar todos tus datos', group: 'Datos y seguridad', ...all, status: 'available', enforcement: 'none', costDriver: false, note: 'Nunca se restringe, tampoco tras dejar de pagar.' },
  { key: 'core.security', label: 'Código, huella, sesiones y borrado de cuenta', group: 'Datos y seguridad', ...all, status: 'available', enforcement: 'none', costDriver: false },
  { key: 'insights.deterministic', label: 'Avisos inteligentes y análisis de cartera sin IA', group: 'Inteligencia', ...all, status: 'available', enforcement: 'none', costDriver: false },

  { key: 'reports.advanced', label: 'Informes semanales, anuales y de cartera (PDF y Excel)', group: 'Informes y fiscalidad', ...plusUp, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'tax.advanced', label: 'Informe para la Renta en PDF y Excel', group: 'Informes y fiscalidad', ...plusUp, status: 'pending-legal', enforcement: 'client', costDriver: false, note: 'Se calcula en el dispositivo. La exportación de movimientos sigue siendo libre.' },
  { key: 'investments.analysis', label: 'Rentabilidad por tiempo (TWR), volatilidad y caída máxima', group: 'Inversiones', ...plusUp, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'planning.simulations', label: 'Simulaciones de objetivos', group: 'Planes', ...plusUp, status: 'available', enforcement: 'server', costDriver: false },
  { key: 'automation', label: 'Suscripciones, pagos repetidos, patrones y anomalías', group: 'Automatización', ...plusUp, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'summaries.scheduled', label: 'Resúmenes periódicos guardados', group: 'Automatización', ...plusUp, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'imports.advanced', label: 'Importar Excel y PDF del banco', group: 'Tu dinero', ...plusUp, status: 'available', enforcement: 'client', costDriver: false },

  { key: 'ai.assistant', label: 'Asistente financiero', group: 'Inteligencia', ...aiOnly, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'ai.smart-notices', label: 'Avisos inteligentes redactados con IA', group: 'Inteligencia', ...aiOnly, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'ai.investment', label: 'Inteligencia de cartera con IA', group: 'Inteligencia', ...aiOnly, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'ai.summaries', label: 'Informes y resúmenes enriquecidos con IA', group: 'Inteligencia', ...aiOnly, status: 'available', enforcement: 'server', costDriver: true },
  { key: 'ai.capture', label: 'Captura avanzada con IA', group: 'Inteligencia', ...aiOnly, status: 'disabled', enforcement: 'server', costDriver: true, note: 'Aún no existe: no se anuncia como disponible.' },
  { key: 'ai.discovery', label: 'Descubrimiento de activos', group: 'Inteligencia', free: NO, plus: NO, intelligence: NO, status: 'experimental', enforcement: 'server', costDriver: true },
];

export interface Price {
  /** Céntimos de euro, IVA incluido (precio final al consumidor). */
  amountCents: number;
  currency: 'EUR';
}

export interface PlanDef {
  tier: Tier;
  label: string;
  tagline: string;
  prices: Partial<Record<Interval, Price>>;
  /** Días de prueba ofrecidos (0 = sin prueba). */
  trialDays: number;
  /** Tope mensual de IA por usuario (USD) que el gateway aplica a este plan. 0 = sin IA con modelo. */
  aiMonthlyUsd: number;
  aiDailyUsd: number;
  aiDailyRuns: number;
}

export interface CatalogVersion {
  version: string;
  publishedAt: string;
  provisional: boolean;
  plans: PlanDef[];
  features: FeatureRow[];
}

/**
 * Versión actual. Precios provisionales: el modelo económico (economics.ts) los evalúa frente a 3,99–7,99 € y
 * 8,99–14,99 €. Topes de IA: con 11,99 € IVA incluido el ingreso neto es ≈ 9,6 € (sin comisiones); un tope de
 * 2,50 $/mes deja el coste de IA por debajo del 25 % del neto incluso para el usuario que lo agota (H.4).
 */
export const CATALOG_2026_12: CatalogVersion = {
  version: '2026-12-03.1',
  publishedAt: '2026-12-03',
  provisional: true,
  plans: [
    { tier: 'free', label: 'Balance Free', tagline: 'Tu dinero ordenado, sin pagar.', prices: { month: { amountCents: 0, currency: 'EUR' } }, trialDays: 0, aiMonthlyUsd: 0, aiDailyUsd: 0, aiDailyRuns: 0 },
    { tier: 'plus', label: 'Balance Plus', tagline: 'Informes, análisis y automatización.', prices: { month: { amountCents: 599, currency: 'EUR' }, year: { amountCents: 5_990, currency: 'EUR' } }, trialDays: 14, aiMonthlyUsd: 0, aiDailyUsd: 0, aiDailyRuns: 0 },
    { tier: 'intelligence', label: 'Balance Intelligence', tagline: 'Todo Plus y un asistente que entiende tus cifras.', prices: { month: { amountCents: 1_199, currency: 'EUR' }, year: { amountCents: 11_990, currency: 'EUR' } }, trialDays: 7, aiMonthlyUsd: 2.5, aiDailyUsd: 0.25, aiDailyRuns: 60 },
  ],
  features: FEATURES,
};

export const CATALOGS: CatalogVersion[] = [CATALOG_2026_12];
export const CURRENT_CATALOG = CATALOG_2026_12;

export function catalogVersion(version: string | null | undefined): CatalogVersion {
  return CATALOGS.find((c) => c.version === version) ?? CURRENT_CATALOG;
}

export function planOf(tier: Tier, catalog: CatalogVersion = CURRENT_CATALOG): PlanDef {
  const plan = catalog.plans.find((p) => p.tier === tier);
  if (!plan) throw new Error(`Plan desconocido: ${tier}`);
  return plan;
}

/** Precio del servidor. El cliente solo envía plan e intervalo: nunca un importe ni un identificador de precio. */
export function priceOf(tier: Tier, interval: Interval, catalog: CatalogVersion = CURRENT_CATALOG): Price | null {
  if (tier === 'free') return null;
  return planOf(tier, catalog).prices[interval] ?? null;
}

export const isTier = (value: unknown): value is Tier => typeof value === 'string' && (TIERS as readonly string[]).includes(value);
export const isInterval = (value: unknown): value is Interval => typeof value === 'string' && (INTERVALS as readonly string[]).includes(value);

/** Problemas de coherencia del catálogo (las pruebas exigen que no haya ninguno). */
export function catalogProblems(catalog: CatalogVersion): string[] {
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const row of catalog.features) {
    if (keys.has(row.key)) problems.push(`Clave repetida: ${row.key}`);
    keys.add(row.key);
    // Un plan superior nunca incluye menos que uno inferior.
    const rank = (a: Access) => (a.kind === 'included' ? 2 : a.kind === 'limit' ? 1 : 0);
    if (rank(row.plus) < rank(row.free) || rank(row.intelligence) < rank(row.plus)) problems.push(`${row.key}: un plan superior incluye menos`);
    if (row.key.startsWith('core.') && (row.free.kind !== 'included' || row.enforcement !== 'none')) problems.push(`${row.key}: el núcleo debe ser gratuito y sin bloqueo`);
  }
  for (const key of ['core.export', 'core.alerts', 'core.security', 'core.movements', 'core.shared-plans']) if (!keys.has(key)) problems.push(`Falta ${key} en el núcleo gratuito`);
  for (const plan of catalog.plans) {
    for (const price of Object.values(plan.prices)) if (!price || !Number.isInteger(price.amountCents) || price.amountCents < 0) problems.push(`${plan.tier}: precio no válido`);
    if (plan.tier !== 'intelligence' && plan.aiMonthlyUsd > 0) problems.push(`${plan.tier}: IA con modelo fuera de Intelligence`);
    if (plan.aiDailyUsd > plan.aiMonthlyUsd) problems.push(`${plan.tier}: tope diario mayor que el mensual`);
  }
  return problems;
}
