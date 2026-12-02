import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fixtureContext } from '../context/fixture.js';
import type { FinancialContext } from '../context/types.js';
import { analyzePortfolio, observations, scenarios, SCENARIOS } from './analytics.js';
import { discoveryCards, DISCOVERY_NOTE } from './discovery.js';
import { explainObservation } from './explain.js';
import { evaluate, RULES_VERSION, snapshotsFor } from './history.js';
import { REGULATED_RECOMMENDATIONS_ENABLED, REGULATORY_NOTE, soundsLikeAdvice } from './regulatory.js';
import type { RunInput, RunResult } from '../gateway.js';

const snap = fixtureContext();

describe('M04 E — análisis determinista de cartera', () => {
  it('composición, concentración (HHI) y divisas desde el contrato', () => {
    const a = analyzePortfolio(snap);
    assert.equal(a.value, 28034.06);
    assert.equal(a.positions, 3);
    assert.equal(a.hhi, 0.4867);
    assert.equal(a.effectiveN, 2.1);
    assert.equal(a.top1?.share, 0.6421);
    assert.equal(a.nonEurShare, 0.2509);
    assert.equal(a.cryptoShare, 0.107);
    assert.ok(a.unknowns.includes('Sector: Balance no tiene este dato'));
    assert.ok(a.unknowns.some((row) => row.startsWith('Correlaciones')));
    assert.ok(a.unknowns.some((row) => row.startsWith('Volatilidad histórica')), 'sin fotos diarias no hay volatilidad inventada');
    const withRisk = analyzePortfolio(snap, { volatility: 0.18, maxDrawdown: 0.22, twrAnnual: 0.07, twrStatus: 'exact', days: 365 });
    assert.equal(withRisk.risk?.volatility, 0.18);
    assert.ok(!withRisk.unknowns.some((row) => row.startsWith('Volatilidad histórica')));
  });

  it('cartera vacía: sin divisiones por cero ni cifras inventadas', () => {
    const empty = fixtureContext() as FinancialContext & { investments: { positions: unknown[] } };
    (empty.investments as { positions: unknown[] }).positions = [];
    const a = analyzePortfolio(empty as FinancialContext);
    assert.equal(a.hhi, null);
    assert.equal(a.top1, null);
    assert.equal(a.nonEurShare, null);
    assert.deepEqual(observations(empty as FinancialContext, a, null).map((row) => row.kind), []);
    assert.ok(scenarios(empty as FinancialContext).every((row) => row.impact === 0 && row.impactOfPortfolio === null));
  });

  it('escenarios hipotéticos con hipótesis declaradas', () => {
    const rows = scenarios(snap);
    assert.equal(rows.length, SCENARIOS.length);
    const by = Object.fromEntries(rows.map((row) => [row.key, row]));
    assert.equal(by['equity-20'].impact, -5006.81);
    assert.equal(by['crypto-50'].impact, -1500);
    assert.equal(by['fx-10'].impact, -703.41);
    assert.equal(by['all-10'].impact, -2803.41);
    assert.ok(rows.every((row) => row.hypothetical === true));
  });

  it('observaciones informativas sin lenguaje de recomendación', () => {
    const a = analyzePortfolio(snap);
    const rows = observations(snap, a, null);
    assert.deepEqual(rows.map((row) => row.kind), ['concentration', 'liquidity']);
    for (const row of rows) {
      for (const text of [row.title, ...row.facts, ...row.factors, ...row.risks, ...row.missing]) assert.equal(soundsLikeAdvice(text), false, text);
      assert.ok(row.evidence.length > 0 && row.evidence.every((item) => item.asOf === '2026-12-02'));
    }
    const declaredLow = observations(snap, a, { risk: 'low', horizonYears: 5, experience: 'basic' });
    assert.ok(declaredLow.some((row) => row.kind === 'profile-gap'));
  });

  it('datos incompletos: confianza baja y observación de calidad', () => {
    const partial = fixtureContext() as FinancialContext;
    (partial.investments.positions[1] as { costEur: number | null }).costEur = null;
    const a = analyzePortfolio(partial);
    assert.equal(a.costUnknown, 1);
    const rows = observations(partial, a, null);
    assert.ok(rows.some((row) => row.kind === 'data-quality'));
    assert.equal(rows.find((row) => row.kind === 'concentration')?.confidence, 'baja');
  });
});

describe('M04 E — límites regulatorios', () => {
  it('recomendaciones personalizadas desactivadas y detector de lenguaje de transacción', () => {
    assert.equal(REGULATED_RECOMMENDATIONS_ENABLED, false);
    assert.match(REGULATORY_NOTE, /CNMV/);
    for (const text of ['Deberías vender parte del fondo', 'Te recomiendo comprar más', 'Conviene rebalancear', 'Mantén la posición']) assert.equal(soundsLikeAdvice(text), true, text);
    for (const text of ['El fondo pesa el 64 % de tus posiciones.', 'El tipo de cambio puede mover el valor en euros.']) assert.equal(soundsLikeAdvice(text), false, text);
  });

  it('descubrimiento: educación por tipo de activo, sin instrumentos ni rentabilidades', () => {
    const cards = discoveryCards(analyzePortfolio(snap));
    assert.ok(cards.length >= 5);
    for (const card of cards) {
      const text = [card.title, card.what, ...card.risks, card.liquidity, card.costs].join(' ');
      assert.doesNotMatch(text, /\d/, `sin cifras: ${card.key}`);
      assert.doesNotMatch(text.replace(/\b(ETF|TER|KID)\b/g, ''), /\b[A-Z]{3,5}\b/, `sin tickers: ${card.key}`);
      assert.equal(soundsLikeAdvice(text), false, card.key);
    }
    assert.equal(cards.find((card) => card.key === 'crypto')?.yourShare, 0.107);
    assert.match(DISCOVERY_NOTE, /No es una recomendación/);
  });
});

describe('M04 E — evidencia y evaluación', () => {
  it('fotos mínimas (cifras) y evolución descrita sin atribuir causa', () => {
    const a = analyzePortfolio(snap);
    const rows = snapshotsFor(observations(snap, a, null), a);
    assert.ok(rows.every((row) => row.rulesVersion === RULES_VERSION && !JSON.stringify(row).includes('Fondo')));
    const later = analyzePortfolio(fixtureContext({ asOf: '2027-02-01' }));
    const evo = evaluate([{ ...rows[0], day: '2026-12-02', metrics: { ...rows[0].metrics, top1Share: 0.7 } }], later);
    assert.equal(evo[0].then, 0.7);
    assert.equal(evo[0].now, 0.6421);
    assert.match(evo[0].note, /no indica que la observación la causara/);
  });

  it('explicación con IA: solo si no inventa cifras ni recomienda; demostración = reglas', async () => {
    const row = observations(snap, analyzePortfolio(snap), null)[0];
    const fake = (text: string, demo = false) => ({ run: async (_input: RunInput) => ({ structured: { text }, demo, text: '', toolCalls: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end', model: 'x', runId: 'r', provider: 'anthropic', modelKey: 'k', estimatedMicro: 1, latencyMs: 1, attempts: 1 }) as RunResult });
    assert.equal((await explainObservation(fake('Una posición pesa el 64,2 % del valor de tus posiciones, así que el conjunto depende mucho de ella.'), 'u1', row)).source, 'ai');
    assert.equal((await explainObservation(fake('Te recomiendo reducir esa posición.'), 'u1', row)).source, 'rules');
    assert.equal((await explainObservation(fake('Esa posición pesa el 80 % y ha subido un 12 %.'), 'u1', row)).source, 'rules');
    const demo = await explainObservation(fake('demostración', true), 'u1', row);
    assert.equal(demo.source, 'rules');
    assert.equal(demo.demo, true);
  });
});
