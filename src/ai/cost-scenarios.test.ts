import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CATALOG_DATA } from './catalog.js';
import { DEFAULT_LIMITS } from './config.js';
import { actionCosts, costScenarios, PROFILES } from './cost-scenarios.js';

test('coste por acción con el modelo que elige el enrutador y precios del catálogo', () => {
  const rows = actionCosts(CATALOG_DATA, '2026-12-02');
  const question = rows.find((row) => row.action === 'question');
  const notice = rows.find((row) => row.action === 'notice');
  assert.ok(question && notice);
  // Pregunta: 8 000 tokens de entrada y 530 de salida a 2 $/10 $ por millón = 0,016 + 0,0053 = 0,0213 $.
  assert.equal(question.micro, 21_300);
  // Aviso enriquecido: modelo económico (0,10 $/0,50 $): 450 × 0,1 + 90 × 0,5 = 90 micro-USD.
  assert.equal(notice.micro, 90);
  assert.ok(!question.models.some((key) => key.includes('opus')), 'nunca el modelo más caro por defecto');
});

test('escenarios: 100/1 000/10 000 usuarios × 4 perfiles, con límites por usuario y globales', () => {
  const { rows } = costScenarios(CATALOG_DATA, '2026-12-02', DEFAULT_LIMITS);
  assert.equal(rows.length, 3 * PROFILES.length);
  const abusive = rows.find((row) => row.users === 100 && row.profile === 'abusive');
  assert.ok(abusive && abusive.perUserDemandUsd > DEFAULT_LIMITS.userMonthlyUsd);
  assert.ok(abusive.perUserCappedUsd <= DEFAULT_LIMITS.userMonthlyUsd);
  for (const row of rows) assert.ok(row.cappedUsd <= DEFAULT_LIMITS.globalMonthlyUsd + 1e-9, 'el tope global nunca se supera');
  const big = rows.find((row) => row.users === 10_000 && row.profile === 'habitual');
  assert.equal(big?.limitedBy, 'global-month');
  assert.ok((big?.served ?? 1) < 1);
});
