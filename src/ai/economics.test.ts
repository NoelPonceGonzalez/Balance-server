import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CATALOG_DATA } from './catalog.js';
import { actionCosts } from './cost-scenarios.js';
import { breakEvenPrice, DEFAULT_ASSUMPTIONS, featureCosts, monthlyCosts, netRevenue, NO_AI_FEATURES, profileMonthlyUsd, scenarioGrid } from './economics.js';

const DAY = '2026-12-02';

test('coste por función: las de M04 no cambian y las nuevas usan el escalón económico', () => {
  const costs = featureCosts(CATALOG_DATA, DAY);
  const m04 = actionCosts(CATALOG_DATA, DAY);
  for (const key of ['question', 'explain', 'notice'] as const) assert.equal(costs.find((row) => row.feature === key)?.micro, m04.find((row) => row.action === key)?.micro);
  const summary = costs.find((row) => row.feature === 'summary');
  assert.deepEqual(summary?.models, ['claude-haiku']);
  // 1.800 × 0,10 + 220 × 0,50 = 290 micro-USD.
  assert.equal(summary?.micro, 290);
});

test('caché de la parte fija: la pregunta cuesta menos; el modelo avanzado cuesta más', () => {
  const plain = featureCosts(CATALOG_DATA, DAY, 'router').find((row) => row.feature === 'question')!.micro;
  const cached = featureCosts(CATALOG_DATA, DAY, 'router-cache').find((row) => row.feature === 'question')!.micro;
  const advanced = featureCosts(CATALOG_DATA, DAY, 'advanced').find((row) => row.feature === 'question')!.micro;
  assert.ok(cached < plain, `${cached} < ${plain}`);
  // Sonnet: primera llamada escribe 2.600 a 2,5 $/M y lee 2.600 a 0,1 $/M en la segunda (en vez de 5.200 a 2 $/M).
  assert.equal(plain - cached, 5_200 * 2 - (2_600 * 2.5 + 2_600 * 0.1));
  assert.ok(advanced > plain);
});

test('rejilla: usuarios × conversión × intensidad × modelo × cupo; solo los de pago usan IA y el cupo manda', () => {
  const rows = scenarioGrid(CATALOG_DATA, DAY);
  assert.equal(rows.length, 3 * 3 * 3 * 3 * 3);
  for (const row of rows) {
    assert.ok(row.perPayingUsd <= row.quotaUsd + 1e-9, 'nunca por encima del cupo por usuario');
    assert.ok(Math.abs(row.aiUsd - row.perPayingUsd * row.paying) <= row.paying * 0.0001 + 1e-9);
  }
  const zero = scenarioGrid(CATALOG_DATA, DAY, { conversions: [0] });
  assert.ok(zero.every((row) => row.aiUsd === 0), 'sin usuarios de pago no hay coste de IA');
  const perProfile = profileMonthlyUsd(featureCosts(CATALOG_DATA, DAY));
  assert.ok(perProfile.light < perProfile.habitual && perProfile.habitual < perProfile.intensive);
});

test('equilibrio: el precio umbral cubre exactamente los costes del mes', () => {
  const [row] = scenarioGrid(CATALOG_DATA, DAY, { users: [1_000], conversions: [0.05], intensities: ['media'], choices: ['router'], quotas: [1] });
  const costs = monthlyCosts(row);
  assert.ok(costs.fixedEur > 0 && costs.variableEur.ai > 0);
  const price = breakEvenPrice(costs);
  assert.ok(price != null && price > 0);
  const covered = netRevenue(price) * row.paying;
  assert.ok(covered >= costs.totalCostEur - 0.01 && covered - costs.totalCostEur < row.paying * 0.02, `${covered} vs ${costs.totalCostEur}`);
  assert.equal(breakEvenPrice({ ...costs, paying: 0 }), null);
  assert.equal(DEFAULT_ASSUMPTIONS.vatRate, 0.21);
});

test('hay funciones completas sin IA', () => {
  assert.ok(NO_AI_FEATURES.length >= 8);
});
