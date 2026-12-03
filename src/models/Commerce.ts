/**
 * MACROFASE 08 — Datos comerciales. Separados del libro financiero del usuario (F.6): una suscripción o una factura
 * de Balance nunca es un movimiento, ni cuenta en el patrimonio. Contratos simples (documentos planos con fechas en
 * ISO) para poder trasladarlos a otra base en M06.1 sin depender de nada propio de MongoDB.
 */
import mongoose from 'mongoose';

const GrantSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: ['internal', 'beta', 'complimentary', 'promo'], required: true },
    tier: { type: String, enum: ['free', 'plus', 'intelligence'], required: true },
    from: { type: String, required: true },
    until: { type: String, default: null },
    revokedAt: { type: String, default: null },
    note: { type: String, default: '', maxlength: 160 },
  },
  { _id: false },
);

const SubscriptionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, unique: true },
    state: { type: String, enum: ['none', 'trialing', 'active', 'past_due', 'grace', 'cancelled', 'expired', 'paused', 'refunded', 'revoked'], default: 'none' },
    tier: { type: String, enum: ['free', 'plus', 'intelligence'], default: 'free' },
    interval: { type: String, enum: ['month', 'year', null], default: null },
    source: { type: String, enum: ['web', 'apple', 'google'], default: 'web' },
    provider: { type: String, default: 'none', maxlength: 40 },
    providerRef: { type: String, default: null, maxlength: 120 },
    catalogVersion: { type: String, default: '', maxlength: 40 },
    periodStart: { type: String, default: null },
    periodEnd: { type: String, default: null },
    trialEnd: { type: String, default: null },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    graceUntil: { type: String, default: null },
    pendingTier: { type: String, enum: ['free', 'plus', 'intelligence', null], default: null },
    beforeDispute: { type: String, default: null },
    lastEventAt: { type: String, default: null },
    /** Concesiones de administración (interno, beta, cortesía, promoción). Aparte de lo pagado. */
    grants: { type: [GrantSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);
SubscriptionSchema.index({ provider: 1, providerRef: 1 }, { sparse: true });

const CheckoutSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    sessionId: { type: String, required: true, unique: true },
    provider: { type: String, required: true, maxlength: 40 },
    tier: { type: String, enum: ['plus', 'intelligence'], required: true },
    interval: { type: String, enum: ['month', 'year'], required: true },
    amountCents: { type: Number, required: true },
    currency: { type: String, default: 'EUR' },
    catalogVersion: { type: String, required: true },
    trialDays: { type: Number, default: 0 },
    status: { type: String, enum: ['open', 'completed', 'declined', 'cancelled', 'expired'], default: 'open' },
    test: { type: Boolean, default: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
CheckoutSchema.index({ userId: 1, createdAt: -1 });
// Los checkouts caducan solos 30 días después de su vencimiento.
CheckoutSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 86_400 });

const BillingEventSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, maxlength: 40 },
    eventId: { type: String, required: true, maxlength: 120 },
    userId: { type: String, default: null, maxlength: 40 },
    type: { type: String, required: true, maxlength: 40 },
    occurredAt: { type: String, required: true },
    receivedAt: { type: String, required: true },
    result: { type: String, enum: ['applied', 'ignored'], required: true },
    reason: { type: String, default: '', maxlength: 60 },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
// Idempotencia: un evento de un proveedor se procesa una sola vez.
BillingEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
BillingEventSchema.index({ userId: 1, at: -1 });
// Registro técnico: 400 días (conciliación y disputas). Las facturas tienen su propio plazo.
BillingEventSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 86_400 });

const InvoiceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', default: null },
    number: { type: String, required: true, unique: true },
    provider: { type: String, required: true, maxlength: 40 },
    providerRef: { type: String, default: '', maxlength: 120 },
    eventId: { type: String, required: true, maxlength: 120 },
    kind: { type: String, enum: ['charge', 'refund'], required: true },
    amountCents: { type: Number, required: true },
    currency: { type: String, default: 'EUR' },
    periodStart: { type: String, default: null },
    periodEnd: { type: String, default: null },
    at: { type: String, required: true },
    /** Cobro de prueba (simulador): nunca es una factura real. */
    test: { type: Boolean, default: true },
    anonymizedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
InvoiceSchema.index({ userId: 1, at: -1 });

/** Eventos de producto mínimos y seudónimos (J). Sin importes, nombres de activos, fotos, preguntas ni bancos. */
const ProductEventSchema = new mongoose.Schema(
  {
    userKey: { type: String, required: true, maxlength: 24 },
    name: { type: String, required: true, maxlength: 40 },
    day: { type: String, required: true },
    props: { type: mongoose.Schema.Types.Mixed, default: null },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
ProductEventSchema.index({ name: 1, day: 1 });
ProductEventSchema.index({ userKey: 1, at: 1 });
ProductEventSchema.index({ at: 1 }, { expireAfterSeconds: 395 * 86_400 });

const ReplySchema = new mongoose.Schema(
  {
    from: { type: String, enum: ['user', 'support'], required: true },
    body: { type: String, required: true, maxlength: 4000 },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const SupportTicketSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    category: { type: String, enum: ['error', 'idea', 'cuenta', 'suscripcion', 'datos', 'otro'], required: true },
    subject: { type: String, required: true, maxlength: 120 },
    body: { type: String, required: true, maxlength: 4000 },
    version: { type: String, default: '', maxlength: 40 },
    platform: { type: String, default: '', maxlength: 40 },
    status: { type: String, enum: ['open', 'answered', 'closed'], default: 'open' },
    priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
    replies: { type: [ReplySchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);
SupportTicketSchema.index({ userId: 1, createdAt: -1 });
SupportTicketSchema.index({ status: 1, updatedAt: -1 });

/** Costes operativos de Balance (I.4). Sin datos de usuarios. */
const OpsCostSchema = new mongoose.Schema(
  {
    month: { type: String, required: true },
    category: { type: String, enum: ['infra', 'database', 'hosting', 'ai', 'market-data', 'email', 'storage', 'backups', 'monitoring', 'billing', 'support', 'other'], required: true },
    provider: { type: String, required: true, maxlength: 60 },
    amount: { type: Number, required: true },
    currency: { type: String, enum: ['EUR', 'USD'], default: 'EUR' },
    /** invoice = factura real; manual = apuntado a mano; estimate = estimación (nunca se muestra como factura). */
    kind: { type: String, enum: ['invoice', 'manual', 'estimate'], required: true },
    note: { type: String, default: '', maxlength: 200 },
  },
  { timestamps: true, versionKey: false },
);
OpsCostSchema.index({ month: 1, category: 1 });

export const Subscription = mongoose.model('PatSubscription', SubscriptionSchema, 'pat_subscriptions');
export const BillingCheckout = mongoose.model('PatBillingCheckout', CheckoutSchema, 'pat_billing_checkouts');
export const BillingEventRecord = mongoose.model('PatBillingEvent', BillingEventSchema, 'pat_billing_events');
export const BillingInvoice = mongoose.model('PatBillingInvoice', InvoiceSchema, 'pat_billing_invoices');
export const ProductEvent = mongoose.model('PatProductEvent', ProductEventSchema, 'pat_product_events');
export const SupportTicket = mongoose.model('PatSupportTicket', SupportTicketSchema, 'pat_support_tickets');
export const OpsCost = mongoose.model('PatOpsCost', OpsCostSchema, 'pat_ops_costs');
