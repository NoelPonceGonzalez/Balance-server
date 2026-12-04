/**
 * MACROFASE 08: comercialización con MongoDB real en memoria. Checkout simulado → webhook firmado → acceso;
 * webhook alterado, repetido o fuera de plazo; cancelar y reanudar; cumplimiento por funcionalidad; soporte aislado;
 * onboarding; y B054 (plan compartido al borrar una cuenta). Nada sale a ningún proveedor.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from '../test/mongo-memory.ts';

await startTestDatabase();
const express = (await import('express')).default;
const { HttpError } = await import('../http.js');
const { User } = await import('../models/User.js');
const { Plan } = await import('../models/Plan.js');
const { Notification } = await import('../models/Notification.js');
const { Subscription, BillingInvoice, BillingEventRecord, SupportTicket } = await import('../models/Commerce.js');
const { signToken, authenticateToken } = await import('../middleware/auth.js');
const commerce = await import('./commerce.js');
const { sign, SIGNATURE_HEADER } = await import('../billing/sandbox.js');
const { deleteUserData } = await import('./delete-user.js');
const { entitlementOf } = await import('../ai/runtime.js');

const SECRET = 'k'.repeat(40);
let server: Server;
let base = '';
let seq = 0;

async function send(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
async function person(name = 'Ana') {
  seq += 1;
  const user = await User.create({ email: `c${seq}@balance.test`, passwordHash: 'no-es-una-contraseña', name });
  const userId = String(user._id);
  return { userId, token: signToken(userId, user.email) };
}
async function webhook(event: Record<string, unknown>, options: { secret?: string; at?: Date; tamper?: boolean } = {}) {
  const raw = JSON.stringify(event);
  const t = Math.floor((options.at ?? new Date()).getTime() / 1000);
  const body = options.tamper ? raw.replace('"plus"', '"intelligence"') : raw;
  const res = await fetch(`${base}/api/billing/webhook/sandbox`, { method: 'POST', headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: sign(options.secret ?? SECRET, raw, t) }, body });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const cfg = (enforce: 'on' | 'off', billing: 'sandbox' | 'off' = 'sandbox') => commerce.setCommerceConfig({ billing, enforce, analytics: 'off', sandboxSecret: SECRET, confirmed: [], ownerApproved: false });

describe('MACROFASE 08: comercialización', () => {
  before(async () => {
    await clearTestDatabase();
    await Promise.all([Subscription, BillingInvoice, BillingEventRecord].map((m) => m.syncIndexes()));
    const { webhookHandler, webhookRaw } = await import('../routes/billing-webhook.js');
    const billing = await import('../routes/billing.js');
    const app = express();
    app.post('/api/billing/webhook/:provider', webhookRaw, webhookHandler);
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/billing', billing.publicBilling);
    app.use('/api/billing', billing.default);
    app.use('/api/support', (await import('../routes/support.js')).default);
    app.use('/api/product', (await import('../routes/product.js')).default);
    app.get('/api/locked', authenticateToken, commerce.requireFeature('automation'), (_req, res) => { res.json({ ok: true }); });
    app.get('/api/export-like', authenticateToken, commerce.requireFeature('core.export'), (_req, res) => { res.json({ ok: true }); });
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      console.error(err);
      res.status(500).json({ error: 'Error interno del servidor.' });
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    await clearTestDatabase();
    cfg('off');
  });
  after(async () => {
    commerce.setCommerceConfig(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  it('con cobros apagados: catálogo público, plan gratuito y checkout no disponible', async () => {
    cfg('off', 'off');
    const a = await person();
    const catalog = await send(null, 'GET', '/api/billing/catalog');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.plans.length, 3);
    assert.equal(catalog.body.provisional, true);
    const me = await send(a.token, 'GET', '/api/billing/me');
    assert.equal(me.body.access.tier, 'free');
    assert.equal(me.body.subscription, null);
    const checkout = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'plus', interval: 'month' });
    assert.equal(checkout.status, 409);
    assert.equal(checkout.body.code, 'billing_off');
  });

  it('checkout simulado: el precio lo pone el servidor y el acceso llega solo por el webhook verificado', async () => {
    const a = await person();
    const created = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'plus', interval: 'month', amountCents: 1, priceId: 'price_hack' });
    assert.equal(created.status, 201);
    assert.equal(created.body.test, true);
    assert.match(created.body.url, /billing=sandbox/);
    const summary = await send(a.token, 'GET', `/api/billing/checkout/${created.body.sessionId}`);
    assert.equal(summary.body.amountCents, 599, 'importe del catálogo, no del cliente');
    assert.equal(summary.body.trialDays, 14, 'primera vez: prueba');
    // Otro usuario no ve ni completa este checkout.
    const b = await person('Luis');
    assert.equal((await send(b.token, 'GET', `/api/billing/checkout/${created.body.sessionId}`)).status, 404);
    assert.equal((await send(b.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' })).status, 409);
    // Antes de confirmar: sigue en gratuito.
    assert.equal((await send(a.token, 'GET', '/api/billing/me')).body.access.tier, 'free');
    const done = await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' });
    assert.equal(done.body.status, 'completed');
    const again = await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' });
    assert.equal(again.status, 409, 'dos pulsaciones no lo completan dos veces');
    const me = await send(a.token, 'GET', '/api/billing/me');
    assert.equal(me.body.access.tier, 'plus');
    assert.equal(me.body.subscription.state, 'trialing');
    assert.equal(me.body.subscription.test, true);
    assert.equal(await BillingEventRecord.countDocuments({}), 1);
  });

  it('acceso interno (creador): Intelligence sin fecha y ningún pago posible', async () => {
    const a = await person('Noel');
    await commerce.grant(a.userId, 'internal', 'intelligence', null, 'creador');
    const me = await send(a.token, 'GET', '/api/billing/me');
    assert.equal(me.body.access.tier, 'intelligence');
    assert.equal(me.body.access.basis, 'internal');
    assert.equal(me.body.access.until, null);
    const checkout = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'intelligence', interval: 'year' });
    assert.equal(checkout.status, 409);
    assert.equal(checkout.body.code, 'internal_access');
    assert.equal((await entitlementOf(a.userId)).plan, 'intelligence');
  });

  it('pago rechazado o cancelado en el checkout: sin acceso', async () => {
    const a = await person();
    const created = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'intelligence', interval: 'year' });
    await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'decline' });
    assert.equal((await send(a.token, 'GET', '/api/billing/me')).body.access.tier, 'free');
  });

  it('webhook HTTP: firma alterada, cuerpo alterado o repetición fuera de plazo → 400; repetido → duplicado', async () => {
    const a = await person();
    const now = new Date();
    const event = { id: 'evt_http_1', type: 'checkout.completed', occurredAt: now.toISOString(), userId: a.userId, providerRef: 'sbx_sub_x', tier: 'plus', interval: 'month', periodStart: now.toISOString(), periodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(), amountCents: 599 };
    assert.equal((await webhook(event, { secret: 'z'.repeat(40) })).status, 400);
    assert.equal((await webhook(event, { tamper: true })).status, 400);
    assert.equal((await webhook(event, { at: new Date(now.getTime() - 20 * 60_000) })).body.code, 'webhook_replay');
    assert.equal(await Subscription.countDocuments({}), 0, 'nada aplicado');
    const first = await webhook(event);
    assert.equal(first.body.outcome, 'applied');
    const second = await webhook(event);
    assert.equal(second.body.outcome, 'duplicate');
    assert.equal(await BillingInvoice.countDocuments({ userId: a.userId }), 1, 'sin factura doble');
    const invoices = await send(a.token, 'GET', '/api/billing/invoices');
    assert.equal(invoices.body.invoices.length, 1);
    assert.equal(invoices.body.invoices[0].test, true);
    assert.match(invoices.body.invoices[0].number, /^PRUEBA/);
  });

  it('webhook con cobros apagados: 404 (no hay proveedor que lo acepte)', async () => {
    cfg('off', 'off');
    assert.equal((await webhook({ id: 'e', type: 'subscription.ended', occurredAt: new Date().toISOString(), userId: 'x', providerRef: 'r' })).status, 404);
  });

  it('cancelar conserva el acceso hasta el fin del periodo; reanudar lo deshace; simulaciones del ciclo', async () => {
    const a = await person();
    const created = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'intelligence', interval: 'month' });
    await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' });
    const cancel = await send(a.token, 'POST', '/api/billing/cancel');
    assert.equal(cancel.body.state, 'cancelled');
    assert.equal((await send(a.token, 'GET', '/api/billing/me')).body.access.tier, 'intelligence');
    const resume = await send(a.token, 'POST', '/api/billing/resume');
    assert.equal(resume.body.state, 'trialing');
    const renew = await send(a.token, 'POST', '/api/billing/sandbox/simulate', { kind: 'renew' });
    assert.equal(renew.body.outcome.outcome, 'applied');
    assert.equal((await send(a.token, 'GET', '/api/billing/me')).body.subscription.state, 'active');
    await send(a.token, 'POST', '/api/billing/sandbox/simulate', { kind: 'refund' });
    const me = await send(a.token, 'GET', '/api/billing/me');
    assert.equal(me.body.access.tier, 'free', 'reembolso total: sin acceso');
    assert.equal((await send(a.token, 'POST', '/api/billing/sandbox/simulate', { kind: 'nope' })).status, 400);
  });

  it('IA: el plan comercial Intelligence se traduce en plan de IA; sin acceso, básico', async () => {
    const a = await person();
    assert.equal((await entitlementOf(a.userId)).plan, 'basic');
    const created = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'intelligence', interval: 'month' });
    await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' });
    assert.equal((await entitlementOf(a.userId)).plan, 'intelligence-trial');
    await send(a.token, 'POST', '/api/billing/sandbox/simulate', { kind: 'dispute' });
    assert.equal((await entitlementOf(a.userId)).plan, 'basic', 'contracargo: deja de consumir IA');
  });

  it('cumplimiento: apagado deja pasar; encendido bloquea lo avanzado con 403 y nunca la exportación', async () => {
    const a = await person();
    assert.equal((await send(a.token, 'GET', '/api/locked')).status, 200);
    cfg('on');
    const locked = await send(a.token, 'GET', '/api/locked');
    assert.equal(locked.status, 403);
    assert.equal(locked.body.code, 'feature_locked');
    assert.equal(locked.body.upgradeTo, 'plus');
    assert.equal((await send(a.token, 'GET', '/api/export-like')).status, 200);
    await commerce.grant(a.userId, 'beta', 'plus', 30, 'beta privada');
    assert.equal((await send(a.token, 'GET', '/api/locked')).status, 200, 'una concesión da acceso');
    assert.equal(await commerce.featureRuns(a.userId, 'automation'), true);
    const sub = await Subscription.findOne({ userId: a.userId }).lean();
    await commerce.revokeGrant(a.userId, (sub!.grants as { id: string }[])[0].id);
    assert.equal(await commerce.featureRuns(a.userId, 'automation'), false, 'al perder el acceso los procesos se detienen');
  });

  it('soporte: cada uno ve solo sus consultas; se ocultan datos bancarios pegados', async () => {
    const a = await person();
    const b = await person('Luis');
    const created = await send(a.token, 'POST', '/api/support/tickets', { category: 'error', subject: 'No carga', body: 'Mi tarjeta 4111 1111 1111 1111 no importa', version: '1.0', platform: 'web' });
    assert.equal(created.status, 201);
    const id = created.body.id;
    assert.ok(id);
    const stored = await SupportTicket.findById(id).lean();
    assert.ok(!stored!.body.includes('4111 1111'));
    assert.equal((await send(b.token, 'GET', `/api/support/tickets/${id}`)).status, 404);
    assert.equal((await send(b.token, 'GET', '/api/support/tickets')).body.tickets.length, 0);
    assert.equal((await send(a.token, 'GET', '/api/support/tickets')).body.tickets.length, 1);
  });

  it('onboarding: se muestra a quien empieza, guarda el progreso y se puede omitir', async () => {
    const a = await person();
    const first = await send(a.token, 'GET', '/api/product/onboarding');
    assert.equal(first.body.show, true);
    await send(a.token, 'PATCH', '/api/product/onboarding', { goals: ['ahorros', 'perfil-de-riesgo'], step: 'first-step' });
    const saved = await send(a.token, 'GET', '/api/product/onboarding');
    assert.deepEqual(saved.body.goals, ['ahorros']);
    assert.equal(saved.body.step, 'first-step');
    assert.ok(saved.body.startedAt);
    await send(a.token, 'PATCH', '/api/product/onboarding', { skipped: true });
    assert.equal((await send(a.token, 'GET', '/api/product/onboarding')).body.show, false);
  });

  it('B054: el creador borra su cuenta; el plan compartido se conserva para el otro, anonimizado y con nuevo dueño', async () => {
    const a = await person('Ana');
    const b = await person('Luis');
    const today = new Date().toISOString().slice(0, 10);
    const shared = await Plan.create({
      userId: a.userId, name: 'Viaje', kind: 'gastos',
      members: [{ userId: a.userId, name: 'Ana', color: '#111111' }, { userId: b.userId, name: 'Luis', color: '#222222' }],
      tripExpenses: [
        { name: 'Cena', amount: 80, paidBy: a.userId, paidByName: 'Ana', date: today, receipt: 'data:image/png;base64,AAAA', charge: 'pending', chargeAccountId: a.userId },
        { name: 'Taxi', amount: 20, paidBy: b.userId, paidByName: 'Luis', date: today },
      ],
      tripActivity: [{ title: 'Ana añadió Cena', body: '80 €' }],
    });
    const personal = await Plan.create({ userId: a.userId, name: 'Colchón', kind: 'liquidez' });
    const solo = await Plan.create({ userId: a.userId, name: 'Solo yo', kind: 'gastos', members: [{ userId: a.userId, name: 'Ana', color: '#111111' }] });
    await deleteUserData(a.userId);
    assert.equal(await Plan.countDocuments({ _id: personal._id }), 0);
    assert.equal(await Plan.countDocuments({ _id: solo._id }), 0);
    const kept = (await Plan.findById(shared._id).lean())!;
    assert.equal(String(kept.userId), b.userId, 'la propiedad pasa al que queda');
    assert.equal(kept.members[0].name, 'Cuenta eliminada');
    assert.ok(kept.members[0].departedAt);
    const dinner = kept.tripExpenses.find((e) => e.name === 'Cena')!;
    assert.equal(dinner.amount, 80, 'importes intactos');
    assert.equal(dinner.receipt, '');
    assert.equal(dinner.charge, 'none');
    assert.equal(dinner.chargeAccountId, null);
    assert.equal(dinner.paidByName, 'Cuenta eliminada');
    assert.ok(!JSON.stringify(kept).includes('Ana'), 'el nombre no queda en el plan');
    assert.equal(await Notification.countDocuments({ userId: b.userId }), 1);
    assert.equal(await User.countDocuments({ _id: a.userId }), 0);
    // Y si después se va el último, el plan se borra.
    await deleteUserData(b.userId);
    assert.equal(await Plan.countDocuments({ _id: shared._id }), 0);
  });

  it('borrar la cuenta: se deja de cobrar, se borra la suscripción y las facturas quedan anonimizadas', async () => {
    const a = await person();
    const created = await send(a.token, 'POST', '/api/billing/checkout', { tier: 'plus', interval: 'month' });
    await send(a.token, 'POST', `/api/billing/sandbox/checkout/${created.body.sessionId}`, { result: 'success' });
    await send(a.token, 'POST', '/api/billing/sandbox/simulate', { kind: 'renew' });
    assert.equal(await BillingInvoice.countDocuments({ userId: a.userId }), 1);
    await deleteUserData(a.userId);
    assert.equal(await Subscription.countDocuments({ userId: a.userId }), 0);
    assert.equal(await BillingInvoice.countDocuments({ userId: a.userId }), 0);
    assert.equal(await BillingInvoice.countDocuments({ userId: null, anonymizedAt: { $ne: null } }), 1);
    assert.equal(await BillingEventRecord.countDocuments({ userId: a.userId }), 0);
  });
});
