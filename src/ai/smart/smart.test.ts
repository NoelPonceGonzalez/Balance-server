import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fixtureContext, FixtureSource } from '../context/fixture.js';
import type { FinancialContext } from '../context/types.js';
import { detect, SMART_CATEGORIES, type SmartCandidate } from './detectors.js';
import { runSmart, previewSmart, type SmartRecord, type SmartSettings, type SmartStore } from './engine.js';
import { inQuietHours, planSmart, type SmartPrefs } from './policy.js';

const prefs = (over: Partial<SmartPrefs> = {}): SmartPrefs => ({ enabled: true, categories: [...SMART_CATEGORIES], maxPerDay: 5, quietFrom: '22:00', quietTo: '08:00', digest: false, cooldownHours: 72, ...over });
const NOON = new Date('2026-12-02T11:00:00Z'); // 12:00 en Madrid

class MemoryStore implements SmartStore {
  rows: (SmartRecord & { userId: string; at: Date })[] = [];
  notices: { userId: string; key: string; title: string; body: string }[] = [];
  settingsOf: Record<string, SmartSettings> = {};
  async settings(userId: string) { return this.settingsOf[userId] ?? null; }
  async state(userId: string) {
    const mine = this.rows.filter((row) => row.userId === userId);
    const last: Record<string, Date> = {};
    for (const row of mine) if (row.status === 'sent') last[row.candidate.category] = row.at;
    return { known: new Set(mine.map((row) => row.candidate.dedupeKey)), sentToday: mine.filter((row) => row.status === 'sent').length, lastByCategory: last, hasAny: mine.length > 0 };
  }
  async record(userId: string, row: SmartRecord) {
    if (this.rows.some((item) => item.userId === userId && item.candidate.dedupeKey === row.candidate.dedupeKey)) return false;
    this.rows.push({ ...row, userId, at: NOON });
    return true;
  }
  async notify(userId: string, notice: { key: string; title: string; body: string }) { this.notices.push({ userId, ...notice }); }
}

function env(smart: Partial<SmartSettings['smart']> = {}) {
  const store = new MemoryStore();
  store.settingsOf.u1 = { timeZone: 'Europe/Madrid', smart: { ...prefs(), enrich: false, ...smart } };
  return { store, source: new FixtureSource({ u1: {}, u2: {} }) };
}

describe('M04 D — detección determinista', () => {
  it('hechos del fixture con claves estables y textos con sus cifras', () => {
    const found = detect(fixtureContext());
    const keys = found.map((row) => row.dedupeKey);
    assert.ok(keys.includes('budget-over:b1:2026-12'));
    assert.ok(keys.includes('goal:g1:50'));
    assert.ok(keys.includes('concentration:p1:60'));
    assert.ok(keys.includes('dividends:2026:4'));
    assert.ok(keys.some((key) => key.startsWith('upcoming:') && key.endsWith(':2026-12-05')) === false, 'seguro de 250 € < umbral');
    assert.ok(keys.some((key) => key.startsWith('upcoming:') && key.endsWith(':2026-12-08')) === false);
    const over = found.find((row) => row.dedupeKey === 'budget-over:b1:2026-12') as SmartCandidate;
    assert.match(over.body, /312\s€ de 250\s€/);
    assert.deepEqual(detect(fixtureContext()).map((row) => row.dedupeKey), keys, 'determinista');
    for (const row of found) assert.doesNotMatch(`${row.title} ${row.body}`, /deberías|te recomiendo|compra|vende/i);
  });

  it('liquidez justa y pagos grandes próximos', () => {
    // Descubierto: ni con la nómina prevista llega para los pagos de los próximos 30 días.
    assert.ok(detect(fixtureContext({ availableCash: -2500 })).some((row) => row.dedupeKey === 'liquidity-short:2026-12'));
    // Con la nómina prevista sí llega: no hay aviso de liquidez.
    assert.ok(!detect(fixtureContext({ availableCash: 100 })).some((row) => row.category === 'liquidity'));
    const tight = detect(fixtureContext({ availableCash: 100 }));
    assert.ok(tight.some((row) => row.category === 'upcoming' && row.body.includes('2026-12-05')), 'con poco efectivo el seguro ya es grande');
    assert.ok(!detect(fixtureContext()).some((row) => row.category === 'liquidity'));
  });

  it('nombres externos saneados', () => {
    const snap = fixtureContext({ positionName: 'X<script>alert(1)</script>‮' });
    const row = detect(snap).find((item) => item.category === 'concentration') as SmartCandidate;
    assert.doesNotMatch(row.title, /<|>|‮/);
  });
});

describe('M04 D — política', () => {
  const candidates = detect(fixtureContext({ availableCash: 100 }));
  it('apagados por defecto: nada sale', () => {
    const plan = planSmart(candidates, prefs({ enabled: false }), { known: new Set(), sentToday: 0, lastByCategory: {} }, NOON, 'Europe/Madrid');
    assert.equal(plan.send.length, 0);
    assert.ok(plan.skipped.every((row) => row.reason === 'disabled'));
  });
  it('prioridad, una por categoría, máximo diario, duplicados y espera', () => {
    const plan = planSmart(candidates, prefs({ maxPerDay: 2 }), { known: new Set(['dividends:2026:4']), sentToday: 0, lastByCategory: { goals: new Date(NOON.getTime() - 3_600_000) } }, NOON, 'Europe/Madrid');
    assert.equal(plan.send.length, 2);
    assert.ok(plan.send.every((row) => row.priority <= 2));
    assert.equal(new Set(plan.send.map((row) => row.category)).size, 2);
    const reasons = new Set(plan.skipped.map((row) => row.reason));
    assert.ok(reasons.has('duplicate') && reasons.has('cooldown') && reasons.has('daily_limit'));
  });
  it('categorías elegidas por el usuario', () => {
    const plan = planSmart(candidates, prefs({ categories: ['budgets'] }), { known: new Set(), sentToday: 0, lastByCategory: {} }, NOON, 'Europe/Madrid');
    assert.deepEqual([...new Set(plan.send.map((row) => row.category))], ['budgets']);
  });
  it('horas de silencio en la zona del usuario, también cruzando medianoche', () => {
    assert.equal(inQuietHours(new Date('2026-12-02T22:30:00Z'), 'Europe/Madrid', '22:00', '08:00'), true); // 23:30
    assert.equal(inQuietHours(new Date('2026-12-02T06:30:00Z'), 'Europe/Madrid', '22:00', '08:00'), true); // 07:30
    assert.equal(inQuietHours(new Date('2026-12-02T07:30:00Z'), 'Europe/Madrid', '22:00', '08:00'), false); // 08:30
    assert.equal(inQuietHours(new Date('2026-12-02T15:00:00Z'), 'America/New_York', '09:00', '17:00'), true);
    const plan = planSmart(candidates, prefs(), { known: new Set(), sentToday: 0, lastByCategory: {} }, new Date('2026-12-02T23:00:00Z'), 'Europe/Madrid');
    assert.equal(plan.send.length, 0);
    assert.ok(plan.deferred.length > 0);
  });
  it('resumen: varias novedades en un solo aviso', () => {
    const plan = planSmart(candidates, prefs({ digest: true }), { known: new Set(), sentToday: 0, lastByCategory: {} }, NOON, 'Europe/Madrid');
    assert.ok(plan.digest && plan.digest.keys.length === plan.send.length && plan.send.length > 1);
  });
});

describe('M04 D — motor', () => {
  it('opt-in: sin activar no hace nada ni carga datos', async () => {
    const { store, source } = env({ enabled: false });
    const report = await runSmart('u1', { store, source, now: () => NOON });
    assert.equal(report.status, 'disabled');
    assert.equal(source.calls.length, 0);
    assert.equal((await runSmart('u2', { store, source, now: () => NOON })).status, 'disabled');
  });

  it('primera pasada: lo informativo es línea base; lo importante se avisa; segunda pasada no repite', async () => {
    const { store, source } = env();
    const first = await runSmart('u1', { store, source, now: () => NOON });
    assert.ok(first.baseline.includes('dividends:2026:4'));
    assert.ok(first.sent.includes('budget-over:b1:2026-12'));
    assert.equal(store.notices.length, first.sent.length);
    assert.ok(store.notices.every((row) => row.key.startsWith('smart:')));
    const second = await runSmart('u1', { store, source, now: () => NOON });
    assert.deepEqual(second.sent, []);
    assert.equal(store.notices.length, first.sent.length);
  });

  it('dos pasadas a la vez no duplican (se registra antes de avisar)', async () => {
    const { store, source } = env();
    await Promise.all([runSmart('u1', { store, source, now: () => NOON }), runSmart('u1', { store, source, now: () => NOON })]);
    const keys = store.notices.map((row) => row.key);
    assert.equal(new Set(keys).size, keys.length);
  });

  it('IA: si falla, tarda o inventa cifras, texto determinista; si acierta, se usa', async () => {
    for (const [enrich, expected] of [
      [async () => { throw new Error('caído'); }, 'det'],
      [async () => null, 'det'],
      [async () => 'Has gastado 999 € de más.', 'det'],
      [async (_: string, row: SmartCandidate) => `Atención: ${row.body}`, 'ai'],
    ] as const) {
      const { store, source } = env({ enrich: true });
      const report = await runSmart('u1', { store, source, now: () => NOON, enrich });
      const over = store.notices.find((row) => row.key === 'smart:budget-over:b1:2026-12');
      assert.ok(over, 'el aviso sale siempre');
      assert.equal(over.body.startsWith('Atención:'), expected === 'ai');
      if (expected === 'det') assert.equal(report.enriched, 0);
    }
  });

  it('sin enriquecer si el usuario no lo activó aunque haya IA', async () => {
    const { store, source } = env({ enrich: false });
    let called = 0;
    await runSmart('u1', { store, source, now: () => NOON, enrich: async () => { called += 1; return 'x'; } });
    assert.equal(called, 0);
  });

  it('vista previa sin efectos', async () => {
    const { store, source } = env({ enabled: false });
    const preview = await previewSmart('u1', { store, source, now: () => NOON });
    assert.equal(preview.enabled, false);
    assert.ok(preview.wouldSend.length > 0);
    assert.equal(store.rows.length, 0);
    assert.equal(store.notices.length, 0);
  });

  it('rendimiento sintético: detección y política para 5 000 usuarios', () => {
    const snaps: FinancialContext[] = Array.from({ length: 5000 }, (_, index) => fixtureContext({ availableCash: 100 + index }));
    const started = performance.now();
    let sent = 0;
    for (const snap of snaps) sent += planSmart(detect(snap), prefs(), { known: new Set(), sentToday: 0, lastByCategory: {} }, NOON, 'Europe/Madrid').send.length;
    const ms = performance.now() - started;
    console.log(`# rendimiento avisos: 5000 usuarios en ${ms.toFixed(0)} ms (${(ms / 5000).toFixed(3)} ms/usuario), ${sent} avisos`);
    assert.ok(ms < 15_000);
  });
});
