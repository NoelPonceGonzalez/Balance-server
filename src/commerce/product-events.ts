/**
 * MACROFASE 08 (J) — Analítica de producto mínima y respetuosa. Puro.
 *
 * - Solo nombres de una lista cerrada y propiedades de una lista cerrada con valores de una lista cerrada:
 *   nada de importes, nombres de activos, comercios, fotos, preguntas a la IA, bancos ni texto libre.
 * - El usuario se guarda como seudónimo (HMAC con un secreto del servidor, recortado): no se puede invertir sin el
 *   secreto y no se cruza con nada de fuera. Sin huellas del dispositivo, sin cookies, sin terceros.
 * - Con ANALYTICS_MODE=off (por defecto) no se guarda nada.
 */
import crypto from 'node:crypto';

export const EVENT_NAMES = [
  'register_started', 'register_completed', 'onboarding_started', 'onboarding_completed', 'onboarding_skipped', 'demo_opened',
  'first_account', 'first_movement', 'first_plan', 'first_import', 'first_ai_question',
  'compare_opened', 'checkout_started', 'subscription_confirmed', 'subscription_cancelled', 'feedback_sent', 'active',
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** Propiedades permitidas y sus valores posibles. Lo que no esté aquí se descarta. */
export const EVENT_PROPS: Record<string, readonly string[]> = {
  tier: ['free', 'plus', 'intelligence'],
  interval: ['month', 'year'],
  platform: ['web', 'pwa', 'ios', 'android'],
  step: ['goals', 'first-step', 'done'],
  goal: ['ahorros', 'inversiones', 'gastos', 'patrimonio', 'objetivos', 'compartidas'],
  category: ['error', 'idea', 'cuenta', 'suscripcion', 'datos', 'otro'],
};

export function cleanProps(props: Record<string, unknown> | null | undefined): Record<string, string> | null {
  if (!props) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(props)) {
    const allowed = EVENT_PROPS[key];
    if (allowed && typeof value === 'string' && allowed.includes(value)) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

export const isEventName = (value: unknown): value is EventName => typeof value === 'string' && (EVENT_NAMES as readonly string[]).includes(value);

/** Seudónimo estable del usuario para analítica (no sirve para identificarlo sin el secreto). */
export function userKey(secret: string, userId: string): string {
  return crypto.createHmac('sha256', `analytics:${secret}`).update(String(userId)).digest('base64url').slice(0, 22);
}

export function shouldStore(mode: 'off' | 'opt-in' | 'opt-out', preference: 'on' | 'off' | null | undefined): boolean {
  if (mode === 'off') return false;
  if (mode === 'opt-in') return preference === 'on';
  return preference !== 'off';
}

export interface EventRow { userKey: string; name: string; day: string; props?: Record<string, string> | null }

export interface ProductMetrics {
  definitions: Record<string, string>;
  registered: number;
  activated: number;
  activationRate: number | null;
  onboardingStarted: number;
  onboardingCompleted: number;
  onboardingAbandonRate: number | null;
  medianDaysToFirstValue: number | null;
  dau: number;
  mau: number;
  checkoutStarted: number;
  subscriptions: number;
  checkoutConversion: number | null;
  cancellations: number;
  cohorts: { week: string; size: number; retained: number[] }[];
}

export const METRIC_DEFINITIONS: Record<string, string> = {
  activation: 'Usuarios que, tras registrarse, crean su primera cuenta, movimiento o plan en 7 días / registrados en el periodo.',
  firstValue: 'Días entre el registro y el primer evento de valor (primera cuenta, movimiento, plan o importación).',
  onboardingAbandon: '1 − onboarding completado / onboarding iniciado (omitir cuenta como no completado).',
  dau: 'Usuarios distintos con el evento «active» en el último día del periodo.',
  mau: 'Usuarios distintos con el evento «active» en los últimos 30 días del periodo.',
  conversion: 'Suscripciones confirmadas / checkouts iniciados (solo eventos; no son ingresos).',
  freeToPlus: 'Usuarios Plus / usuarios activos (de las cuentas de suscripción, no de eventos).',
  churn: 'Cancelaciones del mes / suscripciones activas al inicio del mes (de las suscripciones).',
  cohorts: 'Por semana de registro: % de la cohorte con «active» en las semanas 1, 2, 3 y 4 siguientes.',
};

const dayNum = (day: string) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** Métricas a partir de eventos (seudónimos). Sin datos financieros. */
export function productMetrics(rows: EventRow[], endDay: string): ProductMetrics {
  const by = (name: string) => rows.filter((r) => r.name === name);
  const users = (list: EventRow[]) => new Set(list.map((r) => r.userKey));
  const registeredRows = by('register_completed');
  const registered = users(registeredRows);
  const regDay = new Map<string, number>();
  for (const r of registeredRows) if (!regDay.has(r.userKey) || dayNum(r.day) < regDay.get(r.userKey)!) regDay.set(r.userKey, dayNum(r.day));
  const valueNames = new Set(['first_account', 'first_movement', 'first_plan', 'first_import']);
  const firstValue = new Map<string, number>();
  for (const r of rows) if (valueNames.has(r.name) && (!firstValue.has(r.userKey) || dayNum(r.day) < firstValue.get(r.userKey)!)) firstValue.set(r.userKey, dayNum(r.day));
  const gaps: number[] = [];
  let activated = 0;
  for (const [key, start] of regDay) {
    const value = firstValue.get(key);
    if (value != null && value >= start) {
      gaps.push(value - start);
      if (value - start <= 7) activated += 1;
    }
  }
  gaps.sort((a, b) => a - b);
  const end = dayNum(endDay);
  const active = by('active');
  const dau = users(active.filter((r) => dayNum(r.day) === end)).size;
  const mau = users(active.filter((r) => dayNum(r.day) > end - 30 && dayNum(r.day) <= end)).size;
  const started = users(by('onboarding_started')).size;
  const completed = users(by('onboarding_completed')).size;
  const checkout = users(by('checkout_started')).size;
  const confirmed = users(by('subscription_confirmed')).size;
  const weeks = new Map<number, Set<string>>();
  for (const [key, start] of regDay) {
    const week = Math.floor(start / 7);
    if (!weeks.has(week)) weeks.set(week, new Set());
    weeks.get(week)!.add(key);
  }
  const activeByUser = new Map<string, Set<number>>();
  for (const r of active) {
    if (!activeByUser.has(r.userKey)) activeByUser.set(r.userKey, new Set());
    activeByUser.get(r.userKey)!.add(Math.floor(dayNum(r.day) / 7));
  }
  const cohorts = [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([week, members]) => ({
    week: new Date(week * 7 * 86_400_000).toISOString().slice(0, 10),
    size: members.size,
    retained: [1, 2, 3, 4].map((n) => {
      const count = [...members].filter((key) => activeByUser.get(key)?.has(week + n)).length;
      return members.size ? Math.round((count / members.size) * 1000) / 10 : 0;
    }),
  }));
  const rate = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    definitions: METRIC_DEFINITIONS,
    registered: registered.size,
    activated,
    activationRate: rate(activated, registered.size),
    onboardingStarted: started,
    onboardingCompleted: completed,
    onboardingAbandonRate: started ? Math.round((1 - completed / started) * 1000) / 10 : null,
    medianDaysToFirstValue: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null,
    dau,
    mau,
    checkoutStarted: checkout,
    subscriptions: confirmed,
    checkoutConversion: rate(confirmed, checkout),
    cancellations: users(by('subscription_cancelled')).size,
    cohorts,
  };
}
