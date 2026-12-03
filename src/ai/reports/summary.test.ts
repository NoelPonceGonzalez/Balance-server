import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FIXTURE_CATEGORIES, FIXTURE_TODAY, fixtureMoves } from '../auto/fixture.js';
import { detectRecurring } from '../auto/recurring.js';
import { summaryCandidates } from '../auto/smart-extra.js';
import { AiError } from '../errors.js';
import { buildReport, type ReportInput } from './builder.js';
import { resolvePeriod } from './period.js';
import { dueReport, summariesSweep, type SummaryStore } from './sweep.js';
import { statementsOf } from './statements.js';
import { enrichSummary, rejectSummary } from './summary.js';
import type { ReportContent } from './types.js';

const moves = fixtureMoves();
const input: ReportInput = {
  today: FIXTURE_TODAY, timezone: 'Europe/Madrid', generatedAt: '2026-12-02T10:00:00.000Z', moves, categories: FIXTURE_CATEGORIES, budgets: [],
  recurring: detectRecurring(moves, { today: FIXTURE_TODAY, fixed: [] }), subscriptions: null, netWorth: [], current: null, investments: null, performance: null,
};
const base = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), input);
const report: ReportContent = { ...base, statements: statementsOf(base) };
const spending = report.sections[0].facts.find((fact) => fact.id === 'summary.spending')?.value as number;
const income = report.sections[0].facts.find((fact) => fact.id === 'summary.income')?.value as number;
const es = (value: number) => value.toFixed(2).replace('.', ',');

describe('M05 (H) — redacción con IA validada', () => {
  it('acepta un texto con las cifras del informe', () => {
    assert.equal(rejectSummary(`En noviembre ingresaste ${es(income)} € y gastaste ${es(spending)} €.`, report), null);
  });
  it('rechaza cifras inventadas, consejos, juicios y enlaces', () => {
    assert.match(String(rejectSummary('Gastaste 98.765,43 € este mes.', report)), /cifra sin respaldo/);
    assert.match(String(rejectSummary('Deberías gastar menos en restaurantes.', report)), /consejo/);
    assert.match(String(rejectSummary('Te recomiendo invertir en fondos.', report)), /consejo/);
    assert.match(String(rejectSummary('Una gestión irresponsable.', report)), /consejo|juicio/);
    assert.match(String(rejectSummary('Mira https://example.com', report)), /enlace/);
    assert.match(String(rejectSummary('x'.repeat(500), report)), /largo/);
  });
  it('si la IA inventa, se queda el resumen determinista y se dice por qué', async () => {
    const out = await enrichSummary('u1', report, async () => 'Ahorraste 123.456 € gracias a tu disciplina.');
    assert.equal(out.enriched, false);
    assert.equal(out.text, null);
    assert.match(out.note, /no cuadraba/);
  });
  it('sin permiso o sin IA, explica el motivo sin fallar', async () => {
    const noConsent = await enrichSummary('u1', report, async () => { throw new AiError('no_consent'); });
    assert.equal(noConsent.enriched, false);
    assert.match(noConsent.note, /permiso/);
    const broken = await enrichSummary('u1', report, async () => { throw new Error('red'); });
    assert.match(broken.note, /no ha respondido/);
  });
  it('un texto bueno se acepta y se marca como redactado con IA', async () => {
    const out = await enrichSummary('u1', report, async () => `El gasto del mes fue de ${es(spending)} €.`);
    assert.equal(out.enriched, true);
  });
  it('sin datos no llama a la IA', async () => {
    const empty = buildReport(resolvePeriod('monthly', { month: '2026-11' }, FIXTURE_TODAY), { ...input, moves: [], recurring: [] });
    let called = false;
    const out = await enrichSummary('u1', { ...empty, statements: statementsOf(empty) }, async () => { called = true; return 'x'; });
    assert.equal(called, false);
    assert.equal(out.enriched, false);
  });
});

describe('M05 (H) — resúmenes periódicos', () => {
  it('siempre el último periodo cerrado; apagado no genera', () => {
    assert.deepEqual(dueReport('monthly', FIXTURE_TODAY), { kind: 'monthly', params: {} });
    assert.deepEqual(dueReport('annual', FIXTURE_TODAY), { kind: 'annual', params: { year: '2025' } });
    assert.equal(dueReport('off', FIXTURE_TODAY), null);
    const p = resolvePeriod('weekly', dueReport('weekly', FIXTURE_TODAY)!.params, FIXTURE_TODAY);
    assert.equal(p.partial, false);
  });
  function memoryStore(users: { userId: string; frequency: 'weekly' | 'monthly' | 'annual' | 'off'; enrich: boolean }[]) {
    const saved: { userId: string; kind: string; from: string; summary?: unknown }[] = [];
    let enrichCalls = 0;
    const store: SummaryStore = {
      async users() { return users; },
      async today() { return FIXTURE_TODAY; },
      async exists(userId, kind, from) { return saved.some((row) => row.userId === userId && row.kind === kind && row.from === from); },
      async generate(_userId, kind, params) { return buildReport(resolvePeriod(kind, params, FIXTURE_TODAY), input); },
      async store(userId, content) { saved.push({ userId, kind: content.kind, from: content.period.from }); return { id: String(saved.length), created: true }; },
      async enrich() { enrichCalls += 1; return { text: null, enriched: false, note: 'sin IA' }; },
      async saveSummary(_userId, id, summary) { saved[Number(id) - 1].summary = summary; },
    };
    return { store, saved, enrichCalls: () => enrichCalls };
  }
  it('uno por periodo: una segunda pasada no duplica', async () => {
    const mem = memoryStore([{ userId: 'a', frequency: 'monthly', enrich: false }, { userId: 'b', frequency: 'weekly', enrich: true }]);
    const first = await summariesSweep(mem.store);
    assert.equal(first.created, 2);
    const second = await summariesSweep(mem.store);
    assert.equal(second.created, 0);
    assert.equal(second.existing, 2);
    assert.equal(mem.saved.length, 2);
    assert.equal(mem.enrichCalls(), 1, 'solo quien activó la redacción con IA');
    assert.equal(mem.saved.find((row) => row.userId === 'a')?.from, '2026-11-01');
  });
  it('un error de un usuario no para a los demás', async () => {
    const mem = memoryStore([{ userId: 'x', frequency: 'monthly', enrich: false }, { userId: 'y', frequency: 'monthly', enrich: false }]);
    const store = { ...mem.store, generate: async (userId: string, kind: 'monthly', params: object) => { if (userId === 'x') throw new Error('falla'); return mem.store.generate(userId, kind, params); } };
    const out = await summariesSweep(store as SummaryStore);
    assert.equal(out.errors, 1);
    assert.equal(out.created, 1);
  });
  it('el aviso de resumen listo no lleva cifras ni datos sensibles', () => {
    const [notice] = summaryCandidates([{ id: 'r1', kind: 'monthly', label: 'Noviembre de 2026' }]);
    assert.equal(notice.category, 'summaries');
    assert.equal(notice.dedupeKey, 'summary:r1');
    assert.ok(!/\d/.test(`${notice.title} ${notice.body}`));
    assert.ok(!/€/.test(notice.body));
  });
});
