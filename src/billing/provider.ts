/**
 * MACROFASE 08 (F.2/N.1) — Interfaz de facturación independiente del proveedor. Cualquier proveedor (simulado,
 * Stripe, Paddle, App Store, Google Play) se adapta a esto; el resto de Balance solo conoce esta interfaz y los
 * eventos normalizados de `commerce/subscription.ts`.
 *
 * Nunca se guardan datos de tarjeta: el método de pago vive en el proveedor (portal del cliente).
 */
import type { Interval, Tier } from '../commerce/catalog.js';
import type { BillingEvent, PaidSource } from '../commerce/subscription.js';

export interface CheckoutRequest {
  sessionId: string;
  userId: string;
  tier: Exclude<Tier, 'free'>;
  interval: Interval;
  /** Precio que fija el servidor desde el catálogo (céntimos, IVA incluido). Nunca lo envía el cliente. */
  amountCents: number;
  currency: 'EUR';
  catalogVersion: string;
  trialDays: number;
  returnUrl: string;
}

export interface CheckoutResult {
  /** Adónde lleva el navegador (página del proveedor, o la de prueba de Balance en sandbox). */
  url: string;
  providerSessionId: string;
  /** true = cobro de prueba: la interfaz debe decirlo siempre. */
  test: boolean;
}

export interface WebhookInput {
  rawBody: string;
  headers: Record<string, string | undefined>;
  now: Date;
}

export class WebhookRejected extends Error {
  code: 'signature' | 'replay' | 'payload';
  constructor(code: 'signature' | 'replay' | 'payload', message: string) {
    super(message);
    this.code = code;
  }
}

export interface BillingProvider {
  id: string;
  source: PaidSource;
  test: boolean;
  createCheckout(request: CheckoutRequest): Promise<CheckoutResult>;
  /** Programa la cancelación al final del periodo (el acceso sigue hasta entonces). */
  cancelAtPeriodEnd(providerRef: string): Promise<void>;
  /** Deshace una cancelación programada. */
  resume(providerRef: string): Promise<void>;
  /** Cambia de plan: a más, al momento; a menos, al final del periodo. */
  changePlan(providerRef: string, tier: Exclude<Tier, 'free'>, interval: Interval): Promise<void>;
  /** Enlace al portal del proveedor (método de pago, facturas). null si no lo hay. */
  portalUrl(providerRef: string): Promise<string | null>;
  /** Verifica firma, frescura y forma; devuelve el evento normalizado o lanza WebhookRejected. */
  verifyWebhook(input: WebhookInput): BillingEvent;
}
