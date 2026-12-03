/**
 * MACROFASE 08 (C.2/F.4/F.5) — Suscripción: estados, transiciones explícitas y acceso efectivo. Puro.
 *
 * - El estado solo cambia con eventos verificados del proveedor (webhook firmado o conciliación), nunca con una
 *   redirección de éxito ni con nada que envíe el navegador.
 * - Eventos fuera de orden: cada suscripción guarda el instante del último evento aplicado. Un evento de estado más
 *   antiguo se registra pero no se aplica (no se pierde acceso por un mensaje atrasado); la conciliación con el
 *   proveedor resuelve la duda. Reembolsos y contracargos se aplican siempre: son hechos de dinero, no de estado.
 * - Un mismo evento (mismo id) nunca se aplica dos veces: lo garantiza el almacén (índice único), no esta función.
 * - Las concesiones (interno, beta, cortesía, promoción) son una fuente aparte: no tocan la suscripción pagada y
 *   se revocan por separado.
 */
import { TIER_RANK, type Interval, type Tier } from './catalog.js';

export const SUB_STATES = ['none', 'trialing', 'active', 'past_due', 'grace', 'cancelled', 'expired', 'paused', 'refunded', 'revoked'] as const;
export type SubState = (typeof SUB_STATES)[number];

export const SOURCES = ['web', 'apple', 'google'] as const;
export type PaidSource = (typeof SOURCES)[number];

export const GRANT_KINDS = ['internal', 'beta', 'complimentary', 'promo'] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export interface Grant {
  id: string;
  kind: GrantKind;
  tier: Tier;
  from: string;
  until: string | null;
  revokedAt: string | null;
  note: string;
}

export interface SubscriptionState {
  state: SubState;
  tier: Tier;
  interval: Interval | null;
  source: PaidSource;
  provider: string;
  providerRef: string | null;
  catalogVersion: string;
  periodStart: string | null;
  periodEnd: string | null;
  trialEnd: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  /** Cambio de plan a menos programado para el final del periodo. */
  pendingTier: Tier | null;
  /** Estado antes de un contracargo (para restaurarlo si se gana). */
  beforeDispute: SubState | null;
  lastEventAt: string | null;
}

export const EMPTY_SUBSCRIPTION: SubscriptionState = {
  state: 'none', tier: 'free', interval: null, source: 'web', provider: 'none', providerRef: null, catalogVersion: '', periodStart: null,
  periodEnd: null, trialEnd: null, cancelAtPeriodEnd: false, graceUntil: null, pendingTier: null, beforeDispute: null, lastEventAt: null,
};

export const EVENT_TYPES = [
  'checkout.completed', 'subscription.renewed', 'payment.failed', 'payment.recovered', 'subscription.cancel_scheduled', 'subscription.resumed',
  'subscription.ended', 'subscription.paused', 'subscription.unpaused', 'subscription.plan_changed', 'charge.refunded', 'charge.disputed', 'dispute.closed',
] as const;
export type BillingEventType = (typeof EVENT_TYPES)[number];

/** Evento normalizado: el mismo formato venga de la web, de Apple o de Google (C.5/N.1). */
export interface BillingEvent {
  id: string;
  provider: string;
  source: PaidSource;
  type: BillingEventType;
  /** Instante del hecho según el proveedor (no el de recepción). */
  occurredAt: string;
  userId: string;
  providerRef: string;
  tier?: Tier;
  interval?: Interval;
  catalogVersion?: string;
  periodStart?: string;
  periodEnd?: string;
  trialEnd?: string | null;
  amountCents?: number;
  currency?: string;
  /** Reembolso total (pierde el acceso) o parcial (lo conserva). */
  full?: boolean;
  /** Resultado de un contracargo. */
  outcome?: 'won' | 'lost';
  /** Cambio de plan: cuándo surte efecto (inmediato si falta). */
  effectiveAt?: string;
}

export const GRACE_DAYS = 7;
/** Margen tras el fin del periodo mientras llega la renovación (retrasos del proveedor). */
export const RENEWAL_LEEWAY_HOURS = 48;

const time = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : Number.NaN);
const addDays = (iso: string, days: number) => new Date(time(iso) + days * 86_400_000).toISOString();
const MONEY_EVENTS: BillingEventType[] = ['charge.refunded', 'charge.disputed', 'dispute.closed'];

export interface ApplyResult {
  state: SubscriptionState;
  applied: boolean;
  /** Por qué no se aplicó (registrado junto al evento). */
  reason: 'applied' | 'stale' | 'other-subscription' | 'not-applicable' | 'invalid';
}

/** Aplica un evento verificado. Nunca lanza: lo que no encaja se devuelve como no aplicado, con el motivo. */
export function applyEvent(current: SubscriptionState, event: BillingEvent): ApplyResult {
  const s: SubscriptionState = { ...current };
  const at = time(event.occurredAt);
  if (!Number.isFinite(at)) return { state: current, applied: false, reason: 'invalid' };
  const money = MONEY_EVENTS.includes(event.type);
  const fresh = event.type === 'checkout.completed';
  // Un evento de otra suscripción (anterior) no toca la actual, salvo un alta nueva más reciente.
  if (s.providerRef && event.providerRef !== s.providerRef && !(fresh && (!s.lastEventAt || at >= time(s.lastEventAt)))) {
    return { state: current, applied: false, reason: 'other-subscription' };
  }
  if (!money && s.lastEventAt && at < time(s.lastEventAt)) return { state: current, applied: false, reason: 'stale' };

  const mark = () => {
    if (!s.lastEventAt || at > time(s.lastEventAt)) s.lastEventAt = new Date(at).toISOString();
    return { state: s, applied: true, reason: 'applied' as const };
  };

  switch (event.type) {
    case 'checkout.completed': {
      if (!event.tier || event.tier === 'free' || !event.periodEnd) return { state: current, applied: false, reason: 'invalid' };
      s.tier = event.tier;
      s.interval = event.interval ?? 'month';
      s.source = event.source;
      s.provider = event.provider;
      s.providerRef = event.providerRef;
      s.catalogVersion = event.catalogVersion ?? s.catalogVersion;
      s.periodStart = event.periodStart ?? event.occurredAt;
      s.periodEnd = event.periodEnd;
      s.trialEnd = event.trialEnd ?? null;
      s.state = event.trialEnd && time(event.trialEnd) > at ? 'trialing' : 'active';
      s.cancelAtPeriodEnd = false;
      s.graceUntil = null;
      s.pendingTier = null;
      s.beforeDispute = null;
      return mark();
    }
    case 'subscription.renewed': {
      if (!event.periodEnd) return { state: current, applied: false, reason: 'invalid' };
      if (!['trialing', 'active', 'past_due', 'grace', 'cancelled'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      // Una renovación que no alarga el periodo ya está aplicada (otro id para el mismo cobro): no se cuenta dos veces.
      if (s.periodEnd && time(event.periodEnd) <= time(s.periodEnd)) return { state: current, applied: false, reason: 'not-applicable' };
      s.periodStart = event.periodStart ?? s.periodEnd ?? event.occurredAt;
      s.periodEnd = event.periodEnd;
      s.state = s.cancelAtPeriodEnd ? 'cancelled' : 'active';
      s.trialEnd = null;
      s.graceUntil = null;
      if (s.pendingTier) {
        s.tier = s.pendingTier;
        s.pendingTier = null;
      }
      return mark();
    }
    case 'payment.failed': {
      if (!['trialing', 'active', 'cancelled'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = 'past_due';
      s.graceUntil = addDays(s.periodEnd && time(s.periodEnd) > at ? s.periodEnd : event.occurredAt, GRACE_DAYS);
      return mark();
    }
    case 'payment.recovered': {
      if (!['past_due', 'grace'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = s.cancelAtPeriodEnd ? 'cancelled' : 'active';
      s.graceUntil = null;
      if (event.periodEnd && (!s.periodEnd || time(event.periodEnd) > time(s.periodEnd))) s.periodEnd = event.periodEnd;
      return mark();
    }
    case 'subscription.cancel_scheduled': {
      if (!['trialing', 'active', 'past_due'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.cancelAtPeriodEnd = true;
      if (s.state !== 'past_due') s.state = 'cancelled';
      return mark();
    }
    case 'subscription.resumed': {
      if (s.state !== 'cancelled') return { state: current, applied: false, reason: 'not-applicable' };
      s.cancelAtPeriodEnd = false;
      s.state = s.trialEnd && time(s.trialEnd) > at ? 'trialing' : 'active';
      return mark();
    }
    case 'subscription.ended': {
      if (['none', 'expired', 'refunded', 'revoked'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = 'expired';
      s.cancelAtPeriodEnd = false;
      s.graceUntil = null;
      s.pendingTier = null;
      return mark();
    }
    case 'subscription.paused': {
      if (!['active', 'past_due'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = 'paused';
      return mark();
    }
    case 'subscription.unpaused': {
      if (s.state !== 'paused') return { state: current, applied: false, reason: 'not-applicable' };
      s.state = 'active';
      if (event.periodEnd) s.periodEnd = event.periodEnd;
      return mark();
    }
    case 'subscription.plan_changed': {
      if (!event.tier || event.tier === 'free' || !['trialing', 'active', 'cancelled'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      const later = event.effectiveAt && time(event.effectiveAt) > at;
      if (later) s.pendingTier = event.tier;
      else {
        s.tier = event.tier;
        s.pendingTier = null;
      }
      if (event.interval) s.interval = event.interval;
      if (event.periodEnd) s.periodEnd = event.periodEnd;
      return mark();
    }
    case 'charge.refunded': {
      if (!event.full) return { state: current, applied: false, reason: 'not-applicable' };
      if (['none', 'expired', 'refunded'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = 'refunded';
      s.cancelAtPeriodEnd = false;
      s.pendingTier = null;
      return mark();
    }
    case 'charge.disputed': {
      if (['none', 'revoked', 'refunded'].includes(s.state)) return { state: current, applied: false, reason: 'not-applicable' };
      s.beforeDispute = s.state;
      s.state = 'revoked';
      return mark();
    }
    case 'dispute.closed': {
      if (s.state !== 'revoked' || !s.beforeDispute) return { state: current, applied: false, reason: 'not-applicable' };
      s.state = event.outcome === 'won' ? s.beforeDispute : 'expired';
      s.beforeDispute = null;
      return mark();
    }
    default:
      return { state: current, applied: false, reason: 'invalid' };
  }
}

export interface EffectiveAccess {
  tier: Tier;
  /** De dónde sale el acceso: la suscripción pagada, una concesión o nada. */
  basis: 'subscription' | GrantKind | 'free';
  /** Estado mostrado al usuario (tiene en cuenta fechas: una suscripción vencida sin renovar ya no da acceso). */
  status: SubState | 'grace';
  /** Hasta cuándo se conserva el acceso actual (null = sin fecha o gratuito). */
  until: string | null;
  renews: boolean;
}

/** Estado según la fecha: lo guardado más el paso del tiempo (sin escribir nada). */
export function statusAt(s: SubscriptionState, now: Date): SubState {
  const t = now.getTime();
  if ((s.state === 'active' || s.state === 'trialing') && s.periodEnd && time(s.periodEnd) + RENEWAL_LEEWAY_HOURS * 3_600_000 <= t) return 'grace';
  if (s.state === 'grace' && s.graceUntil && time(s.graceUntil) <= t) return 'expired';
  if (s.state === 'past_due' && s.graceUntil && time(s.graceUntil) <= t) return 'expired';
  if (s.state === 'cancelled' && s.periodEnd && time(s.periodEnd) <= t) return 'expired';
  return s.state;
}

/** Acceso de la suscripción pagada (sin concesiones). */
function paidAccess(s: SubscriptionState, now: Date): { tier: Tier; status: SubState; until: string | null; renews: boolean } {
  const status = statusAt(s, now);
  const t = now.getTime();
  switch (status) {
    case 'trialing':
      return { tier: s.tier, status, until: s.trialEnd ?? s.periodEnd, renews: !s.cancelAtPeriodEnd };
    case 'active':
      return { tier: s.tier, status, until: s.periodEnd, renews: !s.cancelAtPeriodEnd };
    case 'past_due':
      return { tier: s.tier, status, until: s.graceUntil, renews: true };
    case 'grace': {
      // Periodo vencido sin renovación confirmada: se mantiene el acceso unos días (no se castiga un retraso del proveedor).
      const until = s.graceUntil ?? addDays(s.periodEnd ?? now.toISOString(), GRACE_DAYS);
      return time(until) > t ? { tier: s.tier, status, until, renews: true } : { tier: 'free', status: 'expired', until: null, renews: false };
    }
    case 'cancelled':
      return { tier: s.tier, status, until: s.periodEnd, renews: false };
    default:
      return { tier: 'free', status, until: null, renews: false };
  }
}

export function activeGrants(grants: Grant[], now: Date): Grant[] {
  const t = now.getTime();
  return grants.filter((g) => !g.revokedAt && time(g.from) <= t && (!g.until || time(g.until) > t));
}

/** Acceso efectivo: el mejor entre la suscripción pagada y las concesiones vigentes. Lo resuelve siempre el servidor. */
export function effectiveAccess(s: SubscriptionState, grants: Grant[], now: Date): EffectiveAccess {
  const paid = paidAccess(s, now);
  let best: EffectiveAccess = { tier: paid.tier, basis: paid.tier === 'free' ? 'free' : 'subscription', status: paid.status, until: paid.until, renews: paid.renews };
  for (const grant of activeGrants(grants, now)) {
    if (TIER_RANK[grant.tier] > TIER_RANK[best.tier]) best = { tier: grant.tier, basis: grant.kind, status: paid.status, until: grant.until, renews: false };
  }
  return best;
}
