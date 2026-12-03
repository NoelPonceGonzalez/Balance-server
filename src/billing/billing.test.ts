/**
 * MACROFASE 08 (F): proveedor simulado, firma de webhooks, repetición, idempotencia, transacciones, desorden,
 * duplicados, usuario desconocido y facturas. Con el almacén en memoria (misma semántica que el de MongoDB).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SandboxProvider, SIGNATURE_HEADER, sign, verifySignature, parseEvent } from './sandbox.ts';
import { MemoryBillingStore, processEvent } from './process.ts';
import { WebhookRejected } from './provider.ts';
import { effectiveAccess, type BillingEvent } from '../commerce/subscription.ts';

const SECRET = 's'.repeat(40);
const USER = '64b000000000000000000001';
const NOW = new Date('2026-12-03T10:00:00Z');

function harness(clock: () => Date = () => NOW) {
  const store = new MemoryBillingStore();
  store.users.add(USER);
  const deliveries: { raw: string; headers: Record<string, string> }[] = [];
  let provider!: SandboxProvider;
  const deliver = async (raw: string, headers: Record<string, string>) => {
    deliveries.push({ raw, headers });
    const event = provider.verifyWebhook({ rawBody: raw, headers, now: clock() });
    return processEvent(store, event, clock(), true);
  };
  provider = new SandboxProvider(SECRET, deliver, clock);
  return { store, provider, deliveries, deliver };
}

const request = { userId: USER, sessionId: 'cs_1', tier: 'plus' as const, interval: 'month' as const, amountCents: 599, currency: 'EUR' as const, catalogVersion: '2026-12-03.1', trialDays: 0, returnUrl: 'http://localhost:5173/' };

test('el secreto del simulador exige 32 caracteres', () => {
  assert.throws(() => new SandboxProvider('corto', async () => null));
});

test('el checkout simulado devuelve una URL de prueba y NO concede acceso por sí solo', async () => {
  const { provider, store } = harness();
  const result = await provider.createCheckout(request);
  assert.match(result.url, /billing=sandbox&session=cs_1/);
  assert.equal(result.test, true);
  assert.equal(store.subs.size, 0, 'la redirección no da acceso; solo el webhook verificado');
});

test('alta por webhook firmado: suscripción, factura de prueba y acceso', async () => {
  const { provider, store } = harness();
  const outcome = (await provider.completeCheckout(request)) as { outcome: string };
  assert.equal(outcome.outcome, 'applied');
  const sub = store.subs.get(USER)!;
  assert.equal(sub.state, 'active');
  assert.equal(sub.tier, 'plus');
  assert.equal(store.invoices.length, 1);
  assert.equal(store.invoices[0].test, true);
  assert.equal(store.invoices[0].amountCents, 599);
  assert.equal(effectiveAccess(sub, [], NOW).tier, 'plus');
});

test('con prueba gratuita no hay factura hasta el primer cobro', async () => {
  const { provider, store } = harness();
  await provider.completeCheckout({ ...request, tier: 'intelligence', trialDays: 7, amountCents: 1199 });
  assert.equal(store.subs.get(USER)!.state, 'trialing');
  assert.equal(store.invoices.length, 0);
});

test('firma: se rechaza sin firma, con firma alterada, con cuerpo alterado y fuera de plazo (repetición)', async () => {
  const { provider, deliveries } = harness();
  await provider.completeCheckout(request).catch(() => null);
  const { raw, headers } = deliveries[0];
  const check = (body: string, header: string | undefined, now = NOW) => provider.verifyWebhook({ rawBody: body, headers: { [SIGNATURE_HEADER]: header }, now });
  assert.throws(() => check(raw, undefined), (e) => e instanceof WebhookRejected && e.code === 'signature');
  assert.throws(() => check(raw, headers[SIGNATURE_HEADER].slice(0, -1) + (headers[SIGNATURE_HEADER].endsWith('0') ? '1' : '0')), WebhookRejected);
  assert.throws(() => check(raw.replace('"plus"', '"intelligence"'), headers[SIGNATURE_HEADER]), WebhookRejected);
  assert.throws(() => check(raw, headers[SIGNATURE_HEADER], new Date(NOW.getTime() + 10 * 60_000)), (e) => e instanceof WebhookRejected && e.code === 'replay');
  assert.throws(() => check(raw, sign('otro-secreto-de-cuarenta-caracteres-xxxxxx', raw, Math.floor(NOW.getTime() / 1000))), WebhookRejected);
  assert.doesNotThrow(() => verifySignature(SECRET, raw, headers[SIGNATURE_HEADER], NOW));
});

test('el proveedor del evento lo fija el adaptador, no el cuerpo', async () => {
  const { provider } = harness();
  const raw = JSON.stringify({ id: 'e1', provider: 'otro', source: 'apple', type: 'subscription.ended', occurredAt: NOW.toISOString(), userId: USER, providerRef: 'r' });
  const event = provider.verifyWebhook({ rawBody: raw, headers: { [SIGNATURE_HEADER]: sign(SECRET, raw, Math.floor(NOW.getTime() / 1000)) }, now: NOW });
  assert.equal(event.provider, 'sandbox');
  assert.equal(event.source, 'web');
});

test('el mismo webhook entregado dos veces se procesa una sola vez (idempotencia)', async () => {
  const { provider, deliveries, deliver, store } = harness();
  await provider.completeCheckout(request);
  const again = (await deliver(deliveries[0].raw, deliveries[0].headers)) as { outcome: string };
  assert.equal(again.outcome, 'duplicate');
  assert.equal(store.invoices.length, 1, 'sin doble factura');
  assert.equal(store.events.size, 1);
});

test('dos entregas simultáneas del mismo evento: una aplica y otra es duplicada', async () => {
  const store = new MemoryBillingStore();
  store.users.add(USER);
  const event: BillingEvent = { id: 'evt_x', provider: 'sandbox', source: 'web', type: 'checkout.completed', occurredAt: NOW.toISOString(), userId: USER, providerRef: 'sub', tier: 'plus', interval: 'month', periodEnd: '2027-01-03T10:00:00Z', amountCents: 599 };
  const results = await Promise.all([processEvent(store, event, NOW, true), processEvent(store, event, NOW, true)]);
  assert.deepEqual(results.map((r) => r.outcome).sort(), ['applied', 'duplicate']);
  assert.equal(store.invoices.length, 1);
});

test('un fallo a mitad de la transacción no deja nada a medias y el reintento funciona', async () => {
  const store = new MemoryBillingStore();
  store.users.add(USER);
  const event: BillingEvent = { id: 'evt_f', provider: 'sandbox', source: 'web', type: 'checkout.completed', occurredAt: NOW.toISOString(), userId: USER, providerRef: 'sub', tier: 'plus', interval: 'month', periodEnd: '2027-01-03T10:00:00Z', amountCents: 599 };
  for (const step of ['saveSubscription', 'addInvoice'] as const) {
    store.failOn = step;
    await assert.rejects(processEvent(store, event, NOW, true));
    assert.equal(store.events.size, 0, `${step}: el evento no queda registrado`);
    assert.equal(store.subs.size, 0, `${step}: la suscripción no cambia`);
    assert.equal(store.invoices.length, 0, `${step}: sin factura`);
  }
  const retry = await processEvent(store, event, NOW, true);
  assert.equal(retry.outcome, 'applied');
  assert.equal(store.invoices.length, 1);
});

test('un evento de un usuario desconocido (o ya borrado) se registra como ignorado', async () => {
  const store = new MemoryBillingStore();
  const event: BillingEvent = { id: 'evt_u', provider: 'sandbox', source: 'web', type: 'subscription.renewed', occurredAt: NOW.toISOString(), userId: 'nadie', providerRef: 'sub', periodEnd: '2027-01-03T10:00:00Z' };
  const outcome = await processEvent(store, event, NOW, true);
  assert.equal(outcome.outcome, 'ignored');
  assert.equal(store.events.get('sandbox:evt_u')!.result, 'ignored');
  assert.equal(store.subs.size, 0);
});

test('ciclo completo simulado: renovar, fallar, recuperar, reembolsar y contracargo', async () => {
  let now = NOW;
  const clock = () => now;
  const { provider, store } = harness(clock);
  await provider.completeCheckout(request);
  const sub = () => store.subs.get(USER)!;
  now = new Date(Date.parse(sub().periodEnd!) + 1000);
  await provider.simulate('renew', sub(), USER, 599);
  assert.equal(store.invoices.length, 2);
  now = new Date(now.getTime() + 1000);
  await provider.simulate('payment_failed', sub(), USER, 599);
  assert.equal(sub().state, 'past_due');
  now = new Date(now.getTime() + 1000);
  await provider.simulate('payment_recovered', sub(), USER, 599);
  assert.equal(sub().state, 'active');
  now = new Date(now.getTime() + 1000);
  await provider.simulate('dispute', sub(), USER, 599);
  assert.equal(sub().state, 'revoked');
  now = new Date(now.getTime() + 1000);
  await provider.simulate('dispute_won', sub(), USER, 599);
  assert.equal(sub().state, 'active');
  now = new Date(now.getTime() + 1000);
  await provider.simulate('refund', sub(), USER, 599);
  assert.equal(sub().state, 'refunded');
  assert.equal(store.invoices.filter((i) => i.kind === 'refund').length, 1);
  assert.ok(store.invoices.every((i) => i.test));
});

test('cancelar y reanudar por el proveedor simulado; bajar de plan queda para el final del periodo', async () => {
  let now = NOW;
  const { provider, store } = harness(() => now);
  await provider.completeCheckout({ ...request, tier: 'intelligence', amountCents: 1199 });
  const ref = store.subs.get(USER)!.providerRef!;
  now = new Date(now.getTime() + 1000);
  await provider.cancelAtPeriodEnd(ref, USER);
  assert.equal(store.subs.get(USER)!.state, 'cancelled');
  now = new Date(now.getTime() + 1000);
  await provider.resume(ref, USER);
  assert.equal(store.subs.get(USER)!.state, 'active');
  now = new Date(now.getTime() + 1000);
  await provider.changePlan(ref, 'plus', 'month', USER, store.subs.get(USER)!);
  assert.equal(store.subs.get(USER)!.tier, 'intelligence');
  assert.equal(store.subs.get(USER)!.pendingTier, 'plus');
});

test('parseEvent rechaza eventos mal formados', () => {
  assert.throws(() => parseEvent(null), WebhookRejected);
  assert.throws(() => parseEvent({ id: 'x', type: 'inventado', userId: 'u', providerRef: 'r', occurredAt: NOW.toISOString() }), WebhookRejected);
  assert.throws(() => parseEvent({ id: 'x', type: 'checkout.completed', userId: 'u', providerRef: 'r', occurredAt: 'ayer' }), WebhookRejected);
  assert.throws(() => parseEvent({ id: 'x', type: 'checkout.completed', userId: 'u', providerRef: 'r', occurredAt: NOW.toISOString(), tier: 'oro' }), WebhookRejected);
  const ok = parseEvent({ id: 'x', type: 'charge.refunded', userId: 'u', providerRef: 'r', occurredAt: NOW.toISOString(), amountCents: -5, full: true });
  assert.equal(ok.amountCents, undefined, 'importes negativos se descartan');
});
