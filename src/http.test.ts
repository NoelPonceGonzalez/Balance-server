import test from 'node:test';
import assert from 'node:assert/strict';
import { concurrencyLimit, MemoryRateStore, rateLimit, useRateStore, type RateStore } from './http.ts';

type Res = { statusCode: number; body?: unknown; headers: Record<string, string>; listeners: Record<string, (() => void)[]> };
function fakeRes(): Res & { status: (n: number) => Res & { json: (b: unknown) => void }; setHeader: (k: string, v: string) => void; on: (e: string, f: () => void) => void } {
  const res: Res = { statusCode: 200, headers: {}, listeners: {} };
  const api = Object.assign(res, {
    status(n: number) { res.statusCode = n; return Object.assign(res, { json(b: unknown) { res.body = b; } }); },
    setHeader(k: string, v: string) { res.headers[k] = v; },
    on(e: string, f: () => void) { (res.listeners[e] ||= []).push(f); },
  });
  return api as never;
}

test('almacén en memoria: ventana deslizante idéntica a la de siempre', () => {
  const store = new MemoryRateStore();
  const t = 1_000_000;
  for (let i = 0; i < 3; i += 1) assert.equal(store.hit('k', 3, 60_000, t + i).allowed, true);
  const blocked = store.hit('k', 3, 60_000, t + 10);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 59_000);
  assert.equal(store.hit('k', 3, 60_000, t + 60_001).allowed, true);
  assert.equal(store.hit('otra', 3, 60_000, t + 10).allowed, true);
});

test('el middleware responde 429 con Retry-After y código, y deja pasar lo normal', () => {
  const limit = rateLimit(2, 60_000, () => `prueba-${Math.random()}`);
  const fixed = rateLimit(2, 60_000, () => 'fija-m06');
  let passed = 0;
  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    fixed({} as never, res as never, () => { passed += 1; });
    if (i === 2) {
      assert.equal(res.statusCode, 429);
      assert.equal((res.body as { code: string }).code, 'rate_limited');
      assert.ok(Number(res.headers['Retry-After']) >= 1);
    }
  }
  assert.equal(passed, 2);
  let other = 0;
  for (let i = 0; i < 5; i += 1) limit({} as never, fakeRes() as never, () => { other += 1; });
  assert.equal(other, 5);
});

test('un almacén compartido que falla cuenta en memoria: ni deja pasar todo ni bloquea', async () => {
  const broken: RateStore = { hit: () => Promise.reject(new Error('caído')) };
  useRateStore(broken);
  try {
    const limit = rateLimit(2, 60_000, () => 'compartido-roto');
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = fakeRes();
      await new Promise<void>((resolve) => {
        limit({} as never, res as never, () => { outcomes.push('ok'); resolve(); });
        setTimeout(() => { if (res.statusCode === 429) outcomes.push('429'); resolve(); }, 20);
      });
    }
    assert.deepEqual(outcomes, ['ok', 'ok', '429']);
  } finally {
    useRateStore(null);
  }
});

test('concurrencia limitada por clave y total, y se libera al terminar', () => {
  const guard = concurrencyLimit(1, 2, (req) => (req as unknown as { k: string }).k);
  const a1 = fakeRes();
  let started = 0;
  guard({ k: 'a' } as never, a1 as never, () => { started += 1; });
  const a2 = fakeRes();
  guard({ k: 'a' } as never, a2 as never, () => { started += 1; });
  assert.equal(a2.statusCode, 429);
  guard({ k: 'b' } as never, fakeRes() as never, () => { started += 1; });
  const c = fakeRes();
  guard({ k: 'c' } as never, c as never, () => { started += 1; });
  assert.equal(c.statusCode, 429);
  a1.listeners.finish.forEach((f) => f());
  a1.listeners.close.forEach((f) => f());
  guard({ k: 'a' } as never, fakeRes() as never, () => { started += 1; });
  assert.equal(started, 3);
});
