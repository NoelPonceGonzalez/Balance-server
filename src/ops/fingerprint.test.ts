import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFingerprints, Fingerprint, stableStringify } from './fingerprint.ts';

const oid = (hex: string) => ({ toHexString: () => hex });

test('la misma colección en otro orden da la misma huella', () => {
  const docs = [{ _id: oid('a1'), amount: 10, date: new Date('2026-01-01') }, { _id: oid('b2'), amount: -3.5, tags: ['x'] }, { _id: oid('c3'), nested: { z: 1, a: 2 } }];
  const one = new Fingerprint();
  docs.forEach((d) => one.add(d));
  const two = new Fingerprint();
  [...docs].reverse().forEach((d) => two.add({ ...d }));
  assert.equal(one.hex(), two.hex());
  assert.equal(one.count, 3);
});

test('un cambio de un céntimo, un documento de más o de menos cambian la huella', () => {
  const base = [{ _id: oid('a1'), amount: 10 }, { _id: oid('b2'), amount: 20 }];
  const fp = (docs: unknown[]) => { const f = new Fingerprint(); docs.forEach((d) => f.add(d)); return f.hex(); };
  const ref = fp(base);
  assert.notEqual(fp([{ _id: oid('a1'), amount: 10.01 }, base[1]]), ref);
  assert.notEqual(fp([...base, { _id: oid('c3'), amount: 0 }]), ref);
  assert.notEqual(fp([base[0]]), ref);
});

test('serialización estable: orden de claves, fechas e identificadores', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(stableStringify({ at: new Date('2026-12-03T00:00:00Z') }), '{"at":"2026-12-03T00:00:00.000Z"}');
  assert.equal(stableStringify({ id: oid('ff') }), '{"id":"ff"}');
});

test('comparación: solo informa de lo que difiere', () => {
  const before = { pat_movements: { count: 2, hash: 'aa' }, pat_accounts: { count: 1, hash: 'bb' } };
  assert.deepEqual(compareFingerprints(before, { ...before }), []);
  const diffs = compareFingerprints(before, { pat_movements: { count: 3, hash: 'cc' }, pat_accounts: { count: 1, hash: 'bb' } });
  assert.deepEqual(diffs, [{ collection: 'pat_movements', before: 2, after: 3, sameContent: false }]);
});
