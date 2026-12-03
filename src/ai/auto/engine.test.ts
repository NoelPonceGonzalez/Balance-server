import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FIXTURE_CATEGORIES, FIXTURE_TODAY, fixtureMoves } from './fixture.js';
import { analyze, applyExclusions, draftsOf, runAutomation, runBatch, type AutoData, type AutomationPrefs, type AutomationStore, type SuggestionDraft } from './engine.js';

function data(over: Partial<AutoData> = {}): AutoData {
  return {
    today: FIXTURE_TODAY, moves: fixtureMoves({ restaurantSpike: true, gymStops: '2026-09' }), categories: FIXTURE_CATEGORIES,
    fixed: [{ id: 'f1', planId: 'p1', name: 'Spotify', amount: 10.99, direction: 'out', kind: 'recurring', dayOfMonth: 10, subscription: true, status: 'active' }],
    fixedSubscriptions: [{ name: 'Spotify', monthly: 10.99, annual: 131.88 }], budgets: [], snapshots: [], planning: null, concentration: null,
    quality: { unknown: 0, uncategorized: 0, review: 0 }, decisions: {}, ...over,
  };
}

class MemoryStore implements AutomationStore {
  prefsOf: Record<string, AutomationPrefs> = {};
  state = new Map<string, { leaseUntil: Date | null; lastRunAt: Date | null; nextRunAt: Date | null; fingerprint: string }>();
  rows = new Map<string, { draft: SuggestionDraft; stage: string }>();
  print = 'v1';
  loads = 0;
  failLoad = false;
  dataOf: AutoData = data();
  async prefs(userId: string) { return this.prefsOf[userId] ?? null; }
  async acquire(userId: string, now: Date, leaseMs: number) {
    const row = this.state.get(userId) ?? { leaseUntil: null, lastRunAt: null, nextRunAt: null, fingerprint: '' };
    if (row.leaseUntil && row.leaseUntil > now) return null;
    this.state.set(userId, { ...row, leaseUntil: new Date(now.getTime() + leaseMs) });
    return { lastRunAt: row.lastRunAt, nextRunAt: row.nextRunAt, fingerprint: row.fingerprint };
  }
  async release(userId: string, update: { lastRunAt: Date; nextRunAt: Date; fingerprint: string }) { this.state.set(userId, { leaseUntil: null, lastRunAt: update.lastRunAt, nextRunAt: update.nextRunAt, fingerprint: update.fingerprint }); }
  async fingerprint() { return this.print; }
  async load() { this.loads += 1; if (this.failLoad) throw new Error('base caída'); return this.dataOf; }
  async upsert(userId: string, drafts: SuggestionDraft[]) {
    let created = 0;
    for (const draft of drafts) {
      const key = `${userId}|${draft.key}`;
      const current = this.rows.get(key);
      if (!current) { this.rows.set(key, { draft, stage: 'suggested' }); created += 1; } else if (current.stage === 'expired') current.stage = 'suggested';
    }
    return created;
  }
  async expireMissing(userId: string, live: string[]) {
    let n = 0;
    for (const [key, row] of this.rows) if (key.startsWith(`${userId}|`) && ['suggested', 'simulated'].includes(row.stage) && !live.includes(row.draft.key)) { row.stage = 'expired'; n += 1; }
    return n;
  }
}

const PREFS: AutomationPrefs = { enabled: true, kinds: ['recurring', 'anomalies', 'savings'], frequency: 'weekly', excludeCategories: [], excludeMerchants: [] };

describe('M05 A — motor de automatización', () => {
  it('apagada por defecto: no carga nada', async () => {
    const store = new MemoryStore();
    assert.equal((await runAutomation('u1', store)).status, 'disabled');
    assert.equal(store.loads, 0);
  });

  it('primera pasada sugiere; repetir no duplica; sin cambios ni turno, no recalcula', async () => {
    const store = new MemoryStore();
    store.prefsOf.u1 = PREFS;
    const now = new Date('2026-12-02T10:00:00Z');
    const first = await runAutomation('u1', store, { now });
    assert.equal(first.status, 'ok');
    assert.ok(first.suggested > 3);
    const again = await runAutomation('u1', store, { now: new Date(now.getTime() + 60_000) });
    assert.equal(again.status, 'skipped');
    assert.equal(store.loads, 1);
    const forced = await runAutomation('u1', store, { now: new Date(now.getTime() + 120_000), force: true });
    assert.equal(forced.suggested, 0, 'misma clave, misma sugerencia');
    // Cambian los movimientos, pero hace menos de 6 h: espera.
    store.print = 'v2';
    assert.equal((await runAutomation('u1', store, { now: new Date(now.getTime() + 3_600_000) })).status, 'skipped');
    assert.equal((await runAutomation('u1', store, { now: new Date(now.getTime() + 7 * 3_600_000) })).status, 'ok');
  });

  it('bloqueo: dos pasadas a la vez no se pisan; un fallo libera y se reintenta', async () => {
    const store = new MemoryStore();
    store.prefsOf.u1 = PREFS;
    const now = new Date('2026-12-02T10:00:00Z');
    await store.acquire('u1', now, 60_000);
    assert.equal((await runAutomation('u1', store, { now })).status, 'busy');
    // El bloqueo caduca solo (pasada interrumpida) y la siguiente la retoma.
    store.failLoad = true;
    const failed = await runAutomation('u1', store, { now: new Date(now.getTime() + 61_000) });
    assert.equal(failed.status, 'error');
    assert.equal(store.state.get('u1')?.leaseUntil, null);
    store.failLoad = false;
    assert.equal((await runAutomation('u1', store, { now: new Date(now.getTime() + 2 * 3_600_000) })).status, 'ok');
  });

  it('caducan las sugerencias cuyo hecho ya no se da; lo descartado no vuelve', async () => {
    const store = new MemoryStore();
    store.prefsOf.u1 = PREFS;
    await runAutomation('u1', store, { now: new Date('2026-12-02T10:00:00Z') });
    const dismissed = [...store.rows.values()].find((row) => row.draft.kind === 'anomaly');
    assert.ok(dismissed);
    dismissed.stage = 'dismissed';
    store.dataOf = data({ moves: fixtureMoves({}) });
    store.print = 'v3';
    const report = await runAutomation('u1', store, { now: new Date('2026-12-03T10:00:00Z'), force: true });
    assert.ok(report.expired >= 1);
    assert.equal(dismissed.stage, 'dismissed');
  });

  it('exclusiones del usuario y categorías activadas', () => {
    const moves = fixtureMoves({ restaurantSpike: true });
    assert.ok(applyExclusions(moves, { excludeCategories: ['Restaurantes'], excludeMerchants: [] }).every((move) => move.category !== 'Restaurantes'));
    assert.ok(applyExclusions(moves, { excludeCategories: [], excludeMerchants: ['Netflix'] }).every((move) => !/netflix/i.test(move.description || '')));
    const analysis = analyze(data(), PREFS);
    assert.ok(draftsOf(analysis, ['anomalies']).every((row) => row.kind === 'anomaly'));
    assert.ok(!draftsOf(analysis, ['recurring']).some((row) => row.key.includes('spotify')), 'lo que ya es un fijo no se sugiere');
    assert.deepEqual(draftsOf(analysis, []), []);
  });

  it('las sugerencias solo describen y preparan: ninguna lleva una orden de escritura', () => {
    const drafts = draftsOf(analyze(data(), PREFS), PREFS.kinds);
    for (const row of drafts) {
      assert.ok(!('endpoint' in row.payload) && !('write' in row.payload));
      assert.doesNotMatch(`${row.title} ${row.body}`, /fraud|estafa|deberías|te recomiendo/i);
    }
  });

  it('lotes con concurrencia limitada y aislamiento de fallos', async () => {
    let active = 0;
    let peak = 0;
    const out = await runBatch(['a', 'b', 'c', 'd', 'e'], async (id) => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (id === 'c') throw new Error('x');
      return { status: id === 'd' ? 'skipped' : 'ok', suggested: 0, expired: 0, ms: 0 };
    }, 2);
    assert.equal(peak, 2);
    assert.deepEqual(out, { users: 5, ok: 3, skipped: 1, errors: 1 });
  });
});
