import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_DEPENDENCY, CONTEXT_AREAS, ageDays, contextItem, qualityOf } from './context-index.js';

test('las 16 áreas y la dependencia de la pasarela de IA', () => {
  assert.equal(CONTEXT_AREAS.length, 16);
  assert.match(AI_DEPENDENCY, /AI Gateway Foundation/);
});

test('calidad, antigüedad y desconocidos', () => {
  assert.equal(qualityOf({ complete: true, missing: [] }), 'complete');
  assert.equal(qualityOf({ complete: false, missing: ['x'] }), 'partial');
  assert.equal(qualityOf({ complete: true, missing: [] }, { estimate: true }), 'estimated');
  assert.equal(qualityOf({ complete: true, missing: [] }, { empty: true }), 'unknown');
  assert.equal(ageDays('2026-12-02', '2026-11-30'), 2);
  assert.equal(ageDays('2026-12-02', null), null);
  const item = contextItem('tax', { asOf: '2026-12-02', origin: ['ledger'], coverage: { complete: true, missing: [] }, basis: 'confirmed', values: {}, unknowns: ['Informe fiscal: se calcula en el dispositivo'] });
  assert.equal(item.quality, 'partial');
  assert.equal(item.coverage.complete, false);
  assert.deepEqual(item.unknowns, ['Informe fiscal: se calcula en el dispositivo']);
  assert.equal(contextItem('shared', { asOf: '2026-12-02', origin: ['plan'], coverage: { complete: true, missing: [] }, basis: 'mixed', values: {}, shared: true }).scope, 'user-share');
});
