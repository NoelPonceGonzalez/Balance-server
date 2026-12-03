import test from 'node:test';
import assert from 'node:assert/strict';
import { errorCode, jobStates, resetJobs, runJob, stuckJobs, useLeaseStore, type LeaseStore } from './jobs.ts';

test('una vuelta normal queda registrada con duración y resultado', async () => {
  resetJobs();
  let t = 1000;
  const out = await runJob('mercado', async () => { t += 250; }, { now: () => t, intervalMs: 60_000 });
  assert.equal(out, 'ran');
  const [state] = jobStates();
  assert.equal(state.runs, 1);
  assert.equal(state.lastDurationMs, 250);
  assert.equal(state.lastOk, true);
});

test('sin solapes: si la anterior sigue, la nueva se salta', async () => {
  resetJobs();
  let finish!: () => void;
  const first = runJob('lento', () => new Promise<void>((r) => { finish = r; }));
  assert.equal(await runJob('lento', async () => undefined), 'overlap');
  finish();
  assert.equal(await first, 'ran');
  assert.equal(jobStates()[0].skippedOverlap, 1);
});

test('un fallo se registra con un código corto, sin el mensaje, y no lanza', async () => {
  resetJobs();
  const out = await runJob('avisos', async () => { throw Object.assign(new Error('usuario ana@x.es saldo 1234'), { code: 'ECONNRESET' }); });
  assert.equal(out, 'failed');
  const [state] = jobStates();
  assert.equal(state.lastErrorCode, 'ECONNRESET');
  assert.ok(!JSON.stringify(state).includes('ana@x.es'));
  assert.equal(errorCode(new TypeError('x')), 'TypeError');
  assert.equal(errorCode('texto'), 'Error');
});

test('la prioridad baja espera a que termine la alta; la alta nunca espera', async () => {
  resetJobs();
  const order: string[] = [];
  let release!: () => void;
  const high = runJob('mercado', () => new Promise<void>((r) => { release = () => { order.push('mercado'); r(); }; }), { priority: 'high' });
  const low = runJob('resumenes', async () => { order.push('resumenes'); }, { priority: 'low', sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, []);
  release();
  await Promise.all([high, low]);
  assert.deepEqual(order, ['mercado', 'resumenes']);
});

test('con lease: solo la instancia que lo obtiene ejecuta; si el almacén falla, no se ejecuta', async () => {
  resetJobs();
  const held = new Map<string, { holder: string; until: number }>();
  const store: LeaseStore = {
    async acquire(job, holder, ttl, now) {
      const cur = held.get(job);
      if (cur && cur.until > now && cur.holder !== holder) return false;
      held.set(job, { holder, until: now + ttl });
      return true;
    },
    async release() {},
  };
  let runs = 0;
  try {
    useLeaseStore(store, 'A');
    assert.equal(await runJob('mercado', async () => { runs += 1; }, { now: () => 1000 }), 'ran');
    useLeaseStore(store, 'B');
    assert.equal(await runJob('mercado', async () => { runs += 1; }, { now: () => 2000 }), 'lease');
    assert.equal(await runJob('mercado', async () => { runs += 1; }, { now: () => 1000 + 130_000 }), 'ran');
    useLeaseStore({ acquire: () => Promise.reject(new Error('caído')), release: async () => {} }, 'C');
    assert.equal(await runJob('mercado', async () => { runs += 1; }), 'lease');
    assert.equal(runs, 2);
  } finally {
    useLeaseStore(null);
  }
});

test('detecta procesos atascados o que han dejado de ejecutarse', () => {
  const base = { priority: 'high' as const, intervalMs: 60_000, runs: 1, failures: 0, skippedOverlap: 0, skippedLease: 0, lastEndAt: null, lastDurationMs: null, lastOk: true, lastErrorCode: null };
  const now = 10_000_000;
  const states = [
    { ...base, name: 'colgado', running: true, lastStartAt: now - 200_000 },
    { ...base, name: 'parado', running: false, lastStartAt: now - 300_000 },
    { ...base, name: 'bien', running: false, lastStartAt: now - 30_000 },
  ];
  assert.deepEqual(stuckJobs(states, now), ['colgado', 'parado']);
});
