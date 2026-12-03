/**
 * MACROFASE 08: catálogo, estados de suscripción, acceso efectivo, barreras, analítica, soporte, onboarding y
 * modelo económico. Todo puro: sin base de datos.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_CATALOG, FEATURES, catalogProblems, priceOf, planOf } from './catalog.ts';
import { applyEvent, effectiveAccess, EMPTY_SUBSCRIPTION, statusAt, GRACE_DAYS, type BillingEvent, type Grant, type SubscriptionState } from './subscription.ts';
import { aiPlanFor, canUse, featureMap } from './access.ts';
import { environmentOf, OWNER_PHRASE, readCommerce, RELEASE_GATES, validateCommerce } from './gates.ts';
import { cleanProps, isEventName, productMetrics, shouldStore, userKey } from './product-events.ts';
import { cleanTicketText, redactSecrets } from './support.ts';
import { readOnboarding } from './onboarding.ts';
import { ASSUMPTIONS, CONVERSIONS, PRICE_GRID, USER_STEPS, aiCostPerIntelligenceUsd, scenario, sensitivity } from './economics.ts';
import { businessSnapshot } from './business.ts';

const T0 = '2026-12-01T10:00:00.000Z';
const at = (days: number, base = T0) => new Date(Date.parse(base) + days * 86_400_000).toISOString();
let seq = 0;
const ev = (type: BillingEvent['type'], occurredAt: string, extra: Partial<BillingEvent> = {}): BillingEvent => ({
  id: `evt_${++seq}`, provider: 'sandbox', source: 'web', type, occurredAt, userId: 'u1', providerRef: 'sub_1', ...extra,
});
const run = (events: BillingEvent[], start: SubscriptionState = { ...EMPTY_SUBSCRIPTION }) => events.reduce((s, e) => applyEvent(s, e).state, start);
const checkout = (extra: Partial<BillingEvent> = {}) => ev('checkout.completed', T0, { tier: 'plus', interval: 'month', periodStart: T0, periodEnd: at(30), amountCents: 599, ...extra });

// ── Catálogo y matriz ──────────────────────────────────────────────────────────────────────────────
test('el catálogo es coherente y el núcleo es gratuito y sin bloqueo', () => {
  assert.deepEqual(catalogProblems(CURRENT_CATALOG), []);
  for (const row of FEATURES.filter((r) => r.key.startsWith('core.'))) assert.equal(row.free.kind, 'included', row.key);
  // Avisos tradicionales y exportación: nunca de pago (protegidos).
  for (const key of ['core.alerts', 'core.export', 'core.shared-plans', 'core.movements']) {
    const row = FEATURES.find((r) => r.key === key)!;
    assert.equal(row.enforcement, 'none', key);
  }
  assert.ok(CURRENT_CATALOG.provisional);
});

test('precios provisionales del catálogo: Free 0, Plus 5,99 y Intelligence 11,99 (anual con descuento)', () => {
  assert.equal(priceOf('free', 'month'), null, 'el plan gratuito no se cobra: no hay checkout');
  assert.equal(planOf('free').prices.month!.amountCents, 0);
  assert.equal(priceOf('plus', 'month')!.amountCents, 599);
  assert.equal(priceOf('intelligence', 'month')!.amountCents, 1199);
  assert.ok(priceOf('plus', 'year')!.amountCents < 12 * 599);
  assert.ok(priceOf('intelligence', 'year')!.amountCents < 12 * 1199);
  assert.equal(priceOf('free', 'year'), null);
  assert.equal(planOf('plus').aiMonthlyUsd, 0);
  assert.ok(planOf('intelligence').aiMonthlyUsd > 0 && planOf('intelligence').aiMonthlyUsd <= 3);
});

test('un catálogo incoherente se detecta (plan superior con menos, IA fuera de Intelligence)', () => {
  const broken = {
    ...CURRENT_CATALOG,
    plans: CURRENT_CATALOG.plans.map((p) => (p.tier === 'plus' ? { ...p, aiMonthlyUsd: 1 } : p)),
    features: CURRENT_CATALOG.features.map((f) => (f.key === 'automation' ? { ...f, intelligence: { kind: 'not-included' as const } } : f)),
  };
  const problems = catalogProblems(broken);
  assert.ok(problems.some((p) => p.includes('automation')));
  assert.ok(problems.some((p) => p.includes('plus: IA')));
});

// ── Estados de suscripción ─────────────────────────────────────────────────────────────────────────
test('alta, renovación, cancelación programada, reanudación y fin', () => {
  let s = run([checkout()]);
  assert.equal(s.state, 'active');
  assert.equal(s.tier, 'plus');
  s = run([ev('subscription.renewed', at(30), { periodStart: at(30), periodEnd: at(60) })], s);
  assert.equal(s.periodEnd, at(60));
  s = run([ev('subscription.cancel_scheduled', at(35))], s);
  assert.equal(s.state, 'cancelled');
  assert.equal(effectiveAccess(s, [], new Date(at(40))).tier, 'plus', 'cancelar no quita el acceso ya pagado');
  assert.equal(effectiveAccess(s, [], new Date(at(61))).tier, 'free', 'al terminar el periodo pasa a gratuito');
  s = run([ev('subscription.resumed', at(36))], { ...s });
  assert.equal(s.state, 'active');
  s = run([ev('subscription.ended', at(90))], s);
  assert.equal(s.state, 'expired');
  assert.equal(effectiveAccess(s, [], new Date(at(91))).tier, 'free');
});

test('prueba gratuita: trialing hasta trialEnd; el primer cobro llega con la renovación', () => {
  const s = run([checkout({ tier: 'intelligence', periodEnd: at(7), trialEnd: at(7), amountCents: 0 })]);
  assert.equal(s.state, 'trialing');
  const access = effectiveAccess(s, [], new Date(at(3)));
  assert.equal(access.tier, 'intelligence');
  assert.equal(access.status, 'trialing');
  const renewed = run([ev('subscription.renewed', at(7), { periodStart: at(7), periodEnd: at(37), amountCents: 1199 })], s);
  assert.equal(renewed.state, 'active');
  assert.equal(renewed.trialEnd, null);
});

test('pago fallido: periodo de gracia, recuperación o caducidad', () => {
  const s = run([checkout(), ev('payment.failed', at(30))]);
  assert.equal(s.state, 'past_due');
  assert.equal(effectiveAccess(s, [], new Date(at(33))).tier, 'plus', 'en gracia se conserva el acceso');
  assert.equal(effectiveAccess(s, [], new Date(at(30 + GRACE_DAYS + 1))).tier, 'free', 'tras la gracia, gratuito');
  const recovered = run([ev('payment.recovered', at(32), { periodEnd: at(60) })], s);
  assert.equal(recovered.state, 'active');
  assert.equal(recovered.periodEnd, at(60));
});

test('renovación que no llega: gracia automática, sin castigar un retraso del proveedor', () => {
  const s = run([checkout()]);
  assert.equal(statusAt(s, new Date(at(31))), 'active', 'margen de 48 h tras el fin del periodo');
  assert.equal(statusAt(s, new Date(at(33))), 'grace');
  assert.equal(effectiveAccess(s, [], new Date(at(33))).tier, 'plus');
  assert.equal(effectiveAccess(s, [], new Date(at(30 + GRACE_DAYS + 1))).tier, 'free');
});

test('eventos fuera de orden: uno atrasado se ignora y no quita acceso', () => {
  const s = run([checkout(), ev('subscription.renewed', at(30), { periodStart: at(30), periodEnd: at(60) })]);
  const late = applyEvent(s, ev('payment.failed', at(29)));
  assert.equal(late.applied, false);
  assert.equal(late.reason, 'stale');
  assert.equal(late.state.state, 'active');
});

test('la misma renovación con otro identificador no alarga dos veces', () => {
  const s = run([checkout(), ev('subscription.renewed', at(30), { periodStart: at(30), periodEnd: at(60) })]);
  const again = applyEvent(s, ev('subscription.renewed', at(30.1), { periodStart: at(30), periodEnd: at(60) }));
  assert.equal(again.applied, false);
  assert.equal(again.state.periodEnd, at(60));
});

test('eventos de otra suscripción anterior no tocan la actual', () => {
  const s = run([checkout()]);
  const other = applyEvent(s, ev('subscription.ended', at(2), { providerRef: 'sub_viejo' }));
  assert.equal(other.applied, false);
  assert.equal(other.reason, 'other-subscription');
});

test('cambio de plan: subir es inmediato; bajar, al final del periodo', () => {
  const s = run([checkout()]);
  const up = run([ev('subscription.plan_changed', at(5), { tier: 'intelligence', effectiveAt: at(5) })], s);
  assert.equal(up.tier, 'intelligence');
  const down = run([ev('subscription.plan_changed', at(6), { tier: 'plus', effectiveAt: up.periodEnd! })], up);
  assert.equal(down.tier, 'intelligence', 'mantiene lo pagado hasta el final');
  assert.equal(down.pendingTier, 'plus');
  const next = run([ev('subscription.renewed', at(30), { periodStart: at(30), periodEnd: at(60) })], down);
  assert.equal(next.tier, 'plus');
  assert.equal(next.pendingTier, null);
});

test('reembolso total quita el acceso; parcial lo conserva; contracargo revoca y se restaura si se gana', () => {
  const s = run([checkout()]);
  assert.equal(applyEvent(s, ev('charge.refunded', at(2), { full: false, amountCents: 100 })).applied, false);
  const refunded = run([ev('charge.refunded', at(2), { full: true, amountCents: 599 })], s);
  assert.equal(refunded.state, 'refunded');
  assert.equal(effectiveAccess(refunded, [], new Date(at(3))).tier, 'free');
  const disputed = run([ev('charge.disputed', at(3))], s);
  assert.equal(disputed.state, 'revoked');
  assert.equal(effectiveAccess(disputed, [], new Date(at(4))).tier, 'free');
  assert.equal(run([ev('dispute.closed', at(10), { outcome: 'won' })], disputed).state, 'active');
  assert.equal(run([ev('dispute.closed', at(10), { outcome: 'lost' })], disputed).state, 'expired');
});

test('pausa y reanudación', () => {
  const s = run([checkout(), ev('subscription.paused', at(3))]);
  assert.equal(s.state, 'paused');
  assert.equal(effectiveAccess(s, [], new Date(at(4))).tier, 'free');
  assert.equal(run([ev('subscription.unpaused', at(10), { periodEnd: at(40) })], s).state, 'active');
});

test('eventos inválidos no cambian nada', () => {
  const s = run([checkout()]);
  assert.equal(applyEvent(s, ev('subscription.renewed', 'no-es-fecha')).reason, 'invalid');
  assert.equal(applyEvent({ ...EMPTY_SUBSCRIPTION }, ev('checkout.completed', T0, { tier: 'free', periodEnd: at(30) })).reason, 'invalid');
});

// ── Concesiones y acceso efectivo ──────────────────────────────────────────────────────────────────
const grant = (extra: Partial<Grant>): Grant => ({ id: 'g1', kind: 'beta', tier: 'intelligence', from: at(-1), until: at(30), revokedAt: null, note: '', ...extra });

test('concesiones (beta, interna, cortesía, promoción) dan acceso con fecha y se pueden revocar', () => {
  const free = { ...EMPTY_SUBSCRIPTION };
  assert.equal(effectiveAccess(free, [grant({})], new Date(at(1))).tier, 'intelligence');
  assert.equal(effectiveAccess(free, [grant({})], new Date(at(1))).basis, 'beta');
  assert.equal(effectiveAccess(free, [grant({})], new Date(at(31))).tier, 'free', 'caduca');
  assert.equal(effectiveAccess(free, [grant({ revokedAt: at(0) })], new Date(at(1))).tier, 'free', 'revocada');
  assert.equal(effectiveAccess(free, [grant({ kind: 'internal', until: null })], new Date(at(400))).tier, 'intelligence', 'interna sin fecha');
  // La suscripción de pago y una concesión: gana el mejor nivel.
  const plus = run([checkout()]);
  assert.equal(effectiveAccess(plus, [grant({ tier: 'plus', kind: 'promo' })], new Date(at(1))).basis, 'subscription');
  assert.equal(effectiveAccess(plus, [grant({ kind: 'complimentary' })], new Date(at(1))).tier, 'intelligence');
});

test('acceso por funcionalidad: con cumplimiento apagado nadie pierde nada; encendido, solo bloquea lo avanzado del servidor', () => {
  const free = effectiveAccess({ ...EMPTY_SUBSCRIPTION }, [], new Date(T0));
  const off = canUse('automation', free, 'off');
  assert.equal(off.allowed, true);
  assert.equal(off.included, false);
  assert.equal(off.reason, 'preview');
  const on = canUse('automation', free, 'on');
  assert.equal(on.allowed, false);
  assert.equal(on.upgradeTo, 'plus');
  assert.equal(canUse('core.export', free, 'on').allowed, true, 'exportar nunca se bloquea');
  assert.equal(canUse('core.alerts', free, 'on').allowed, true, 'avisos tradicionales gratuitos');
  assert.equal(canUse('tax.advanced', free, 'on').allowed, true, 'lo calculado en el dispositivo no se puede impedir: se presenta');
  assert.equal(canUse('ai.capture', free, 'on').allowed, false, 'lo deshabilitado no se ofrece');
  assert.equal(canUse('no.existe', free, 'off').allowed, false);
  const plus = effectiveAccess(run([checkout()]), [], new Date(at(1)));
  assert.equal(canUse('automation', plus, 'on').allowed, true);
  assert.equal(canUse('ai.assistant', plus, 'on').upgradeTo, 'intelligence');
  const map = featureMap(plus, 'on');
  assert.equal(Object.keys(map).length, FEATURES.length);
});

test('plan de IA según el acceso: básico sin Intelligence; prueba con la mitad del cupo; al terminar, básico', () => {
  const free = effectiveAccess({ ...EMPTY_SUBSCRIPTION }, [], new Date(T0));
  assert.equal(aiPlanFor(free).plan, 'basic');
  const trial = run([checkout({ tier: 'intelligence', periodEnd: at(7), trialEnd: at(7), amountCents: 0 })]);
  const trialAi = aiPlanFor(effectiveAccess(trial, [], new Date(at(1))));
  assert.equal(trialAi.plan, 'intelligence-trial');
  assert.equal(trialAi.limits!.userMonthlyUsd, planOf('intelligence').aiMonthlyUsd / 2);
  const paid = run([checkout({ tier: 'intelligence' })]);
  assert.equal(aiPlanFor(effectiveAccess(paid, [], new Date(at(1)))).plan, 'intelligence');
  assert.equal(aiPlanFor(effectiveAccess(paid, [], new Date(at(45)))).plan, 'basic', 'sin renovar y pasada la gracia, sin IA de pago');
});

// ── Barreras de lanzamiento ────────────────────────────────────────────────────────────────────────
test('por defecto todo apagado y sin errores', () => {
  const report = validateCommerce({});
  assert.deepEqual(report.errors, []);
  assert.equal(report.commerce.billing, 'off');
  assert.equal(report.commerce.enforce, 'off');
  assert.equal(report.commerce.analytics, 'off');
  assert.equal(report.pendingGates.length, RELEASE_GATES.length);
});

test('sandbox no arranca en producción (salvo staging con secreto) y live nunca arranca en esta versión', () => {
  assert.ok(validateCommerce({ BILLING_MODE: 'sandbox', NODE_ENV: 'production' }).errors.length > 0);
  assert.ok(validateCommerce({ BILLING_MODE: 'sandbox', NODE_ENV: 'production', APP_ENV: 'staging' }).errors.some((e) => e.includes('SECRET')));
  assert.deepEqual(validateCommerce({ BILLING_MODE: 'sandbox', NODE_ENV: 'production', APP_ENV: 'staging', BILLING_SANDBOX_SECRET: 'x'.repeat(40) }).errors, []);
  assert.ok(validateCommerce({ BILLING_MODE: 'sandbox', BILLING_SANDBOX_SECRET: 'corto' }).errors.length > 0);
  const all = RELEASE_GATES.map((g) => g.id).join(',');
  const live = validateCommerce({ BILLING_MODE: 'live', COMMERCE_GATES_CONFIRMED: all, COMMERCE_OWNER_APPROVAL: OWNER_PHRASE, BALANCE_COMMERCIAL_MODE: 'on', HSTS: 'on', AUTH_SESSIONS: 'on' });
  assert.ok(live.errors.some((e) => e.includes('adaptador')), 'sin adaptador real no hay cobros reales');
  assert.ok(validateCommerce({ BILLING_MODE: 'live' }).errors.length >= 4);
});

test('entornos separados: desarrollo, demostración, sandbox, beta privada y comercial', () => {
  assert.equal(environmentOf({}, readCommerce({})), 'desarrollo');
  assert.equal(environmentOf({ APP_ENV: 'staging' }, readCommerce({})), 'demostración');
  assert.equal(environmentOf({ BILLING_MODE: 'sandbox' }, readCommerce({ BILLING_MODE: 'sandbox' })), 'sandbox');
  assert.equal(environmentOf({ NODE_ENV: 'production' }, readCommerce({})), 'beta privada');
  assert.equal(environmentOf({}, readCommerce({ BILLING_MODE: 'live' })), 'comercial');
});

// ── Analítica respetuosa ───────────────────────────────────────────────────────────────────────────
test('analítica: lista cerrada de eventos y propiedades, seudónimo y consentimiento', () => {
  assert.ok(isEventName('first_movement'));
  assert.ok(!isEventName('amount_entered'));
  assert.deepEqual(cleanProps({ tier: 'plus', amount: 1200, asset: 'BTC', bank: 'X', interval: 'semana' }), { tier: 'plus' });
  assert.equal(cleanProps({ amount: 3 }), null);
  const key = userKey('secreto', '64b000000000000000000001');
  assert.equal(key.length, 22);
  assert.equal(key, userKey('secreto', '64b000000000000000000001'));
  assert.notEqual(key, userKey('otro', '64b000000000000000000001'));
  assert.equal(shouldStore('off', 'on'), false);
  assert.equal(shouldStore('opt-in', null), false);
  assert.equal(shouldStore('opt-in', 'on'), true);
  assert.equal(shouldStore('opt-out', null), true);
  assert.equal(shouldStore('opt-out', 'off'), false);
});

test('métricas de producto: activación, primer valor, onboarding, DAU/MAU, conversión y cohortes', () => {
  const rows = [
    { userKey: 'a', name: 'register_completed', day: '2026-11-02' },
    { userKey: 'a', name: 'first_account', day: '2026-11-03' },
    { userKey: 'b', name: 'register_completed', day: '2026-11-02' },
    { userKey: 'b', name: 'first_movement', day: '2026-11-20' },
    { userKey: 'c', name: 'register_completed', day: '2026-11-03' },
    { userKey: 'a', name: 'onboarding_started', day: '2026-11-02' },
    { userKey: 'a', name: 'onboarding_completed', day: '2026-11-02' },
    { userKey: 'b', name: 'onboarding_started', day: '2026-11-02' },
    { userKey: 'a', name: 'active', day: '2026-11-10' },
    { userKey: 'a', name: 'active', day: '2026-11-30' },
    { userKey: 'b', name: 'active', day: '2026-11-25' },
    { userKey: 'a', name: 'checkout_started', day: '2026-11-10' },
    { userKey: 'b', name: 'checkout_started', day: '2026-11-11' },
    { userKey: 'a', name: 'subscription_confirmed', day: '2026-11-10' },
  ];
  const m = productMetrics(rows, '2026-11-30');
  assert.equal(m.registered, 3);
  assert.equal(m.activated, 1);
  assert.equal(m.activationRate, 33.3);
  assert.ok(m.medianDaysToFirstValue! >= 1 && m.medianDaysToFirstValue! <= 18);
  assert.equal(m.onboardingAbandonRate, 50);
  assert.equal(m.dau, 1);
  assert.equal(m.mau, 2);
  assert.equal(m.checkoutConversion, 50);
  assert.ok(m.cohorts.length >= 1);
  assert.ok(Object.keys(m.definitions).length >= 5);
});

// ── Soporte y onboarding ───────────────────────────────────────────────────────────────────────────
test('soporte: se ocultan IBAN, tarjetas y tokens pegados sin querer', () => {
  const text = redactSecrets('Mi IBAN ES91 2100 0418 4502 0005 1332 y tarjeta 4111 1111 1111 1111, token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123');
  assert.ok(!text.includes('2100 0418'));
  assert.ok(!text.includes('4111 1111'));
  assert.ok(!text.includes('eyJhbGci'));
  assert.equal(cleanTicketText('  hola\u0000 mundo  ', 100), 'hola mundo');
  assert.equal(cleanTicketText(42, 100), '');
  assert.equal(cleanTicketText('hola '.repeat(20), 10).length, 10);
});

test('onboarding: objetivos de una lista cerrada, sin perfil de riesgo, progreso guardado', () => {
  const state = readOnboarding({ goals: ['ahorros', 'inversiones', 'riesgo-alto', 3], step: 'first-step', firstStep: 'cuenta', startedAt: new Date(T0) });
  assert.deepEqual(state.goals, ['ahorros', 'inversiones']);
  assert.equal(state.step, 'first-step');
  assert.equal(state.firstStep, 'cuenta');
  assert.equal(state.startedAt, T0);
  assert.equal(readOnboarding(null).step, 'goals');
  assert.equal(readOnboarding({ firstStep: 'invertir-todo' }).firstStep, null);
});

// ── Modelo económico ───────────────────────────────────────────────────────────────────────────────
test('modelo económico: escenarios coherentes en toda la rejilla', () => {
  for (const users of USER_STEPS) {
    for (const conversion of CONVERSIONS) {
      const r = scenario(users, conversion);
      assert.ok(r.paying <= r.active && r.active <= r.registered);
      assert.equal(r.plus + r.intelligence, r.paying);
      assert.ok(r.netOfVatEur <= r.grossEur);
      assert.ok(r.netRevenueEur <= r.netOfVatEur);
      assert.ok(Number.isFinite(r.operatingEur));
    }
  }
  // Más usuarios de pago, más contribución.
  assert.ok(scenario(10_000, 0.1).contributionEur > scenario(10_000, 0.05).contributionEur);
  // Precio más alto, más ingreso neto.
  assert.ok(scenario(5_000, 0.05, { plus: PRICE_GRID.plus[3], intelligence: PRICE_GRID.intelligence[3] }).netRevenueEur > scenario(5_000, 0.05, { plus: PRICE_GRID.plus[0], intelligence: PRICE_GRID.intelligence[0] }).netRevenueEur);
});

test('la IA nunca supera el tope del plan y deja margen positivo por usuario Intelligence', () => {
  const usd = aiCostPerIntelligenceUsd(ASSUMPTIONS);
  assert.ok(usd <= ASSUMPTIONS.aiCapUsd + 1e-9);
  assert.ok(scenario(5_000, 0.05).marginByPlan.intelligence > 0);
  const doubled = aiCostPerIntelligenceUsd({ ...ASSUMPTIONS, aiMultiplier: 10 });
  assert.ok(doubled <= ASSUMPTIONS.aiCapUsd + 1e-9, 'aunque el uso se dispare, el tope manda');
});

test('sensibilidad: cada caso mueve el resultado en la dirección esperada', () => {
  const { base, cases } = sensitivity();
  const by = (label: string) => cases.find((c) => c.label.startsWith(label))!.result;
  assert.ok(by('La conversión baja').operatingEur < base.operatingEur);
  assert.ok(by('Los datos de mercado').operatingEur < base.operatingEur);
  assert.ok(by('Reembolsos').netRevenueEur < base.netRevenueEur);
  assert.equal(cases.length, 10);
});

test('resumen de negocio de administración: separa cobros reales y de prueba, y costes reales de estimados', () => {
  const now = new Date(at(10));
  const snap = businessSnapshot({
    now, registered: 10, active30: 6,
    subscriptions: [
      { state: 'active', tier: 'plus', interval: 'month', provider: 'sandbox', periodEnd: at(20), cancelAtPeriodEnd: false, graceUntil: null, trialEnd: null } as never,
      { state: 'trialing', tier: 'intelligence', interval: 'month', provider: 'sandbox', periodEnd: at(15), cancelAtPeriodEnd: false, graceUntil: null, trialEnd: at(15) } as never,
    ],
    invoices: [{ amountCents: 599, kind: 'charge', test: true } as never],
    costs: [{ category: 'infra', provider: 'AWS EC2', amount: 7.6, currency: 'USD', kind: 'invoice' }, { category: 'database', provider: 'MongoDB Atlas', amount: 28, currency: 'EUR', kind: 'estimate' }],
    aiUsdMonth: 0.4, usdToEur: 0.92, vatRate: 0.21,
  });
  assert.equal(snap.revenue.mrrGrossEur, 0, 'lo de prueba no es ingreso real');
  assert.equal(snap.revenue.mrrTestEur, 5.99);
  assert.equal(snap.revenue.last30ChargedEur, 0);
  assert.equal(snap.subscriptions.test, 2);
  assert.equal(snap.users.trials, 1);
  assert.equal(snap.costs.invoice, 6.99);
  assert.equal(snap.costs.estimate, 28);
  assert.ok(!/movimiento|saldo|patrimonio/i.test(Object.keys(snap).join(' ')));
});
