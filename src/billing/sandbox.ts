/**
 * MACROFASE 08 (F.2/F.3) — Proveedor de cobro SIMULADO. No mueve dinero, no habla con nadie de fuera y todo lo
 * que produce va marcado como prueba. Sirve para ejercitar el circuito completo como si fuera un proveedor real:
 * checkout → webhook firmado → verificación → evento idempotente → acceso.
 *
 * La firma imita la de los proveedores habituales: cabecera `balance-signature: t=<segundos>,v1=<hex>` con
 * HMAC-SHA256 de `${t}.${cuerpo}`. Se rechaza lo que no esté firmado, esté alterado o tenga más de 5 minutos.
 */
import crypto from 'node:crypto';
import { isInterval, isTier, type Interval, type Tier } from '../commerce/catalog.js';
import { EVENT_TYPES, type BillingEvent, type BillingEventType, type SubscriptionState } from '../commerce/subscription.js';
import { WebhookRejected, type BillingProvider, type CheckoutRequest, type CheckoutResult, type WebhookInput } from './provider.js';

export const SIGNATURE_HEADER = 'balance-signature';
export const TOLERANCE_SECONDS = 300;

export function sign(secret: string, rawBody: string, timestamp: number): string {
  const mac = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export function verifySignature(secret: string, rawBody: string, header: string | undefined, now: Date): void {
  if (!header) throw new WebhookRejected('signature', 'Falta la firma.');
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  const given = parts.v1 || '';
  if (!Number.isInteger(t) || !/^[a-f0-9]{64}$/.test(given)) throw new WebhookRejected('signature', 'Firma mal formada.');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given, 'hex'))) throw new WebhookRejected('signature', 'Firma no válida.');
  if (Math.abs(now.getTime() / 1000 - t) > TOLERANCE_SECONDS) throw new WebhookRejected('replay', 'Firma caducada: posible repetición.');
}

/** Lo que el simulador «envía» al webhook: cuerpo y cabeceras, igual que haría un proveedor por HTTP. */
export type Delivery = (rawBody: string, headers: Record<string, string>) => Promise<unknown>;

const iso = (d: Date) => d.toISOString();
const addInterval = (from: Date, interval: Interval) => {
  const d = new Date(from);
  if (interval === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
};

export class SandboxProvider implements BillingProvider {
  id = 'sandbox';
  source = 'web' as const;
  test = true;
  secret: string;
  deliver: Delivery;
  clock: () => Date;

  constructor(secret: string, deliver: Delivery, clock: () => Date = () => new Date()) {
    if (secret.length < 32) throw new Error('El secreto del simulador necesita al menos 32 caracteres.');
    this.secret = secret;
    this.deliver = deliver;
    this.clock = clock;
  }

  async createCheckout(request: CheckoutRequest): Promise<CheckoutResult> {
    return { url: `${request.returnUrl}?billing=sandbox&session=${encodeURIComponent(request.sessionId)}`, providerSessionId: `sbx_cs_${request.sessionId}`, test: true };
  }

  /** Envía un evento firmado al webhook (como haría el proveedor). */
  async emit(event: Omit<BillingEvent, 'provider' | 'source' | 'id'> & { id?: string }): Promise<unknown> {
    const full: BillingEvent = { ...event, id: event.id ?? `sbx_evt_${crypto.randomBytes(9).toString('hex')}`, provider: this.id, source: this.source };
    const raw = JSON.stringify(full);
    return this.deliver(raw, { [SIGNATURE_HEADER]: sign(this.secret, raw, Math.floor(this.clock().getTime() / 1000)), 'content-type': 'application/json' });
  }

  /** Pago correcto en el checkout simulado: el alta llega por webhook, no por la redirección. */
  async completeCheckout(request: CheckoutRequest & { providerRef?: string }): Promise<unknown> {
    const now = this.clock();
    const trialEnd = request.trialDays > 0 ? new Date(now.getTime() + request.trialDays * 86_400_000) : null;
    const periodEnd = trialEnd ?? addInterval(now, request.interval);
    return this.emit({
      type: 'checkout.completed', occurredAt: iso(now), userId: request.userId, providerRef: request.providerRef ?? `sbx_sub_${request.sessionId}`,
      tier: request.tier, interval: request.interval, catalogVersion: request.catalogVersion, periodStart: iso(now), periodEnd: iso(periodEnd),
      trialEnd: trialEnd ? iso(trialEnd) : null, amountCents: trialEnd ? 0 : request.amountCents, currency: request.currency,
    });
  }

  async cancelAtPeriodEnd(providerRef: string, userId = ''): Promise<void> {
    await this.emit({ type: 'subscription.cancel_scheduled', occurredAt: iso(this.clock()), userId, providerRef });
  }

  async resume(providerRef: string, userId = ''): Promise<void> {
    await this.emit({ type: 'subscription.resumed', occurredAt: iso(this.clock()), userId, providerRef });
  }

  async changePlan(providerRef: string, tier: Exclude<Tier, 'free'>, interval: Interval, userId = '', current?: SubscriptionState): Promise<void> {
    const now = this.clock();
    const down = current && tier !== current.tier && tier === 'plus';
    await this.emit({ type: 'subscription.plan_changed', occurredAt: iso(now), userId, providerRef, tier, interval, effectiveAt: down && current?.periodEnd ? current.periodEnd : iso(now) });
  }

  async portalUrl(): Promise<string | null> {
    return null;
  }

  /** Simulaciones de ciclo de vida (solo en modo sandbox): renovar, fallar el cobro, reembolsar, contracargo… */
  async simulate(kind: SandboxSimulation, sub: SubscriptionState, userId: string, amountCents: number): Promise<unknown> {
    if (!sub.providerRef) throw new Error('No hay suscripción de prueba.');
    const now = this.clock();
    const base = { occurredAt: iso(now), userId, providerRef: sub.providerRef };
    switch (kind) {
      case 'renew': {
        const from = sub.periodEnd ? new Date(sub.periodEnd) : now;
        return this.emit({ ...base, type: 'subscription.renewed', periodStart: iso(from), periodEnd: iso(addInterval(from, sub.interval ?? 'month')), amountCents, currency: 'EUR' });
      }
      case 'payment_failed': return this.emit({ ...base, type: 'payment.failed' });
      case 'payment_recovered': return this.emit({ ...base, type: 'payment.recovered' });
      case 'refund': return this.emit({ ...base, type: 'charge.refunded', full: true, amountCents, currency: 'EUR' });
      case 'dispute': return this.emit({ ...base, type: 'charge.disputed', amountCents, currency: 'EUR' });
      case 'dispute_won': return this.emit({ ...base, type: 'dispute.closed', outcome: 'won' });
      case 'dispute_lost': return this.emit({ ...base, type: 'dispute.closed', outcome: 'lost' });
      case 'end': return this.emit({ ...base, type: 'subscription.ended' });
      default: throw new Error('Simulación desconocida.');
    }
  }

  verifyWebhook(input: WebhookInput): BillingEvent {
    verifySignature(this.secret, input.rawBody, input.headers[SIGNATURE_HEADER], input.now);
    let body: unknown;
    try {
      body = JSON.parse(input.rawBody);
    } catch {
      throw new WebhookRejected('payload', 'Cuerpo no válido.');
    }
    // El proveedor y el origen los fija el adaptador que verificó la firma, no el cuerpo.
    return { ...parseEvent(body), provider: this.id, source: this.source };
  }
}

export const SANDBOX_SIMULATIONS = ['renew', 'payment_failed', 'payment_recovered', 'refund', 'dispute', 'dispute_won', 'dispute_lost', 'end'] as const;
export type SandboxSimulation = (typeof SANDBOX_SIMULATIONS)[number];

/** Valida la forma de un evento normalizado (venga de donde venga). */
export function parseEvent(body: unknown): BillingEvent {
  const e = body as Record<string, unknown>;
  const text = (v: unknown, max = 120) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const id = text(e?.id);
  const type = text(e?.type, 40) as BillingEventType | null;
  const userId = typeof e?.userId === 'string' && e.userId.length <= 40 ? e.userId : null;
  const ref = text(e?.providerRef);
  const occurredAt = text(e?.occurredAt, 40);
  if (!id || !type || !(EVENT_TYPES as readonly string[]).includes(type) || userId == null || !ref || !occurredAt || Number.isNaN(Date.parse(occurredAt))) {
    throw new WebhookRejected('payload', 'Evento incompleto.');
  }
  const event: BillingEvent = { id, provider: text(e.provider, 40) ?? 'unknown', source: e.source === 'apple' || e.source === 'google' ? e.source : 'web', type, occurredAt, userId, providerRef: ref };
  if (e.tier !== undefined) {
    if (!isTier(e.tier)) throw new WebhookRejected('payload', 'Plan no válido.');
    event.tier = e.tier;
  }
  if (e.interval !== undefined) {
    if (!isInterval(e.interval)) throw new WebhookRejected('payload', 'Periodicidad no válida.');
    event.interval = e.interval;
  }
  for (const key of ['periodStart', 'periodEnd', 'effectiveAt', 'catalogVersion', 'currency'] as const) {
    const value = text(e[key], 40);
    if (value) event[key] = value;
  }
  if (e.trialEnd === null || typeof e.trialEnd === 'string') event.trialEnd = (e.trialEnd as string | null) ?? null;
  if (typeof e.amountCents === 'number' && Number.isInteger(e.amountCents) && e.amountCents >= 0) event.amountCents = e.amountCents;
  if (typeof e.full === 'boolean') event.full = e.full;
  if (e.outcome === 'won' || e.outcome === 'lost') event.outcome = e.outcome;
  return event;
}
