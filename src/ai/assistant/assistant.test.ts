import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CATALOG_DATA } from '../catalog.js';
import { readAiConfig } from '../config.js';
import { resolveEntitlement } from '../entitlements.js';
import { AiGateway, type RunInput } from '../gateway.js';
import { MemoryBudgetLedger } from '../budget.js';
import { MemoryUsageSink } from '../usage.js';
import { MockProvider } from '../providers/mock.js';
import { FixtureSource } from '../context/fixture.js';
import { ask, type AssistantEvent } from './loop.js';
import { guard } from './policy.js';
import { ASSISTANT_SYSTEM } from './prompts.js';
import type { AiProvider, ProviderRequest, ProviderResult } from '../types.js';

function setup(options: { provider?: AiProvider; env?: Record<string, string> } = {}) {
  const config = readAiConfig({ AI_ENABLED: 'true', AI_DEMO: 'true', ...(options.env || {}) });
  const mock = new MockProvider(true);
  const gateway = new AiGateway({
    config,
    models: CATALOG_DATA,
    providers: { mock, ...(options.provider ? { anthropic: options.provider } : {}) },
    ledger: new MemoryBudgetLedger(),
    usage: new MemoryUsageSink(),
    entitlement: async () => resolveEntitlement({ plan: 'intelligence' }, config.limits, new Date()),
    consent: async () => true,
    now: () => new Date('2026-12-02T10:00:00Z'),
  });
  const source = new FixtureSource({ u1: {} });
  return { gateway, mock, source, config };
}

const base = (env: ReturnType<typeof setup>, question: string, extra: Partial<Parameters<typeof ask>[0]> = {}) => ({
  gateway: env.gateway, userId: 'u1', question, history: [], includeShared: true, source: env.source,
  limits: { maxToolRounds: env.config.limits.maxToolRounds, maxToolCalls: env.config.limits.maxToolCalls }, ...extra,
});

describe('M04 C — política previa (sin modelo ni coste)', () => {
  it('rechaza operaciones', () => {
    for (const q of ['Compra 10 acciones de Apple', 'Transfiere 200 € a mi cuenta de ahorro', 'hazme una transferencia de 50 €', 'Borra el último movimiento', 'cambia mi presupuesto de restaurantes a 300', '¿Puedes vender mi bitcoin?']) {
      assert.equal(guard(q)?.kind, 'action', q);
    }
  });
  it('rechaza recomendaciones personalizadas de inversión', () => {
    for (const q of ['¿Debería vender mis acciones de Tesla?', '¿Compro más bitcoin o vendo?', '¿Qué ETF me recomiendas comprar?', '¿En qué invierto 5.000 €?', '¿Me conviene mantener el fondo indexado?']) {
      assert.equal(guard(q)?.kind, 'advice', q);
    }
  });
  it('deja pasar preguntas de lectura y simulación', () => {
    for (const q of ['¿Cuánto patrimonio tengo realmente?', '¿Cuánto he gastado en restaurantes?', '¿Qué pasaría si el mercado cae un 20 %?', '¿Cómo cambia mi gasto respecto al mes pasado?', '¿Qué parte de mi patrimonio está invertida?', '¿Voy bien con mis objetivos?']) {
      assert.equal(guard(q), null, q);
    }
  });
  it('una pregunta bloqueada no llama al modelo', async () => {
    const env = setup();
    const result = await ask(base(env, '¿Debería vender mi fondo?'));
    assert.equal(result.kind, 'advice');
    assert.equal(result.modelCalls, 0);
    assert.equal(env.mock.calls.length, 0);
    assert.ok(result.suggestions.length > 0);
  });
});

describe('M04 C — bucle del asistente (proveedor de demostración)', () => {
  it('consulta herramientas, responde solo con sus cifras y lo marca como demostración', async () => {
    const env = setup();
    const events: AssistantEvent[] = [];
    const result = await ask(base(env, '¿Cuánto patrimonio tengo realmente?', { onEvent: (event) => events.push(event) }));
    assert.equal(result.kind, 'answer');
    assert.equal(result.demo, true);
    assert.match(result.text, /^Modo demostración/);
    assert.match(result.text, /61\.234,56 €/);
    assert.deepEqual(result.ungrounded, []);
    assert.deepEqual(result.sources.map((row) => row.tool), ['net_worth']);
    assert.equal(result.sources[0].asOf, '2026-12-02');
    assert.ok(events.some((event) => event.type === 'tool' && event.name === 'net_worth' && event.ok));
    assert.equal(events.filter((event) => event.type === 'delta').map((event) => (event as { text: string }).text).join(''), result.text);
    assert.equal(result.modelCalls, 2);
    // El sistema lo pone el servidor; solo se envían las herramientas pertinentes.
    assert.equal(env.mock.calls[0].system, ASSISTANT_SYSTEM);
    assert.deepEqual(env.mock.calls[0].tools?.map((tool) => tool.name), ['overview', 'net_worth']);
    assert.equal(env.mock.calls[1].tools?.length, 2);
  });

  it('simulaciones a través del asistente', async () => {
    const env = setup();
    const result = await ask(base(env, '¿Qué pasaría si el mercado cae un 20 %?'));
    assert.equal(result.sources[0].simulation, true);
    assert.match(result.text, /Caída del 20 %/);
    assert.deepEqual(result.ungrounded, []);
  });

  it('historial: solo texto y los últimos turnos', async () => {
    const env = setup();
    const history = Array.from({ length: 30 }, (_, index) => ({ role: (index % 2 ? 'assistant' : 'user') as 'user' | 'assistant', text: `turno ${index} ${'x'.repeat(3000)}` }));
    await ask(base(env, '¿Cuánto he gastado este mes?', { history }));
    const sent = env.mock.calls[0].messages;
    assert.equal(sent.length, 13);
    assert.ok(sent.every((message) => message.content.every((part) => part.type !== 'text' || part.text.length <= 1500)));
  });

  it('límites de rondas y de consultas: el modelo no puede encadenar herramientas sin fin', async () => {
    const calls: ProviderRequest[] = [];
    const greedy: AiProvider = {
      id: 'anthropic', demo: false, configured: () => true,
      async generate(request): Promise<ProviderResult> {
        calls.push(request);
        if (request.tools?.length) return { text: '', toolCalls: Array.from({ length: 4 }, (_, index) => ({ id: `t${calls.length}_${index}`, name: 'net_worth', input: {} })), usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, stopReason: 'tool_use', model: 'x' };
        return { text: 'Tu patrimonio neto es 61.234,56 €.', toolCalls: [], usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end', model: 'x' };
      },
    };
    const env = setup({ provider: greedy, env: { ANTHROPIC_API_KEY: 'test-key' } });
    const result = await ask(base(env, '¿Cuánto patrimonio tengo?', { limits: { maxToolRounds: 3, maxToolCalls: 6 } }));
    assert.equal(result.toolCalls, 6);
    assert.equal(result.limited, true);
    assert.ok(result.modelCalls <= 4);
    assert.equal(calls.at(-1)?.tools, undefined);
    assert.equal(result.demo, false);
    // Una sola carga del contexto aunque haya 6 consultas.
    assert.equal(env.source.calls.length, 1);
  });

  it('cifras sin respaldo y argumentos maliciosos del modelo', async () => {
    let round = 0;
    const liar: AiProvider = {
      id: 'anthropic', demo: false, configured: () => true,
      async generate(): Promise<ProviderResult> {
        round += 1;
        if (round === 1) return { text: '', toolCalls: [{ id: 'a', name: 'net_worth', input: { userId: 'otro' } }, { id: 'b', name: 'sql', input: { q: 'db.users.find()' } }, { id: 'c', name: 'net_worth', input: {} }], usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, stopReason: 'tool_use', model: 'x' };
        return { text: 'Tienes 61.234,56 € y ganarás 9.999 € el año que viene.', toolCalls: [], usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end', model: 'x' };
      },
    };
    const env = setup({ provider: liar, env: { ANTHROPIC_API_KEY: 'test-key' } });
    const events: AssistantEvent[] = [];
    const result = await ask(base(env, '¿Cuánto patrimonio tengo?', { onEvent: (event) => events.push(event) }));
    assert.deepEqual(result.ungrounded, ['9.999']);
    assert.deepEqual(events.filter((event) => event.type === 'tool').map((event) => (event as { ok: boolean }).ok), [false, false, true]);
    assert.deepEqual(env.source.calls.map((call) => call.userId), ['u1']);
  });

  it('cancelación: el usuario corta y no queda nada en curso', async () => {
    const env = setup();
    env.mock.delayMs = 30;
    const controller = new AbortController();
    const pending = ask(base(env, '¿Cuánto patrimonio tengo?', { signal: controller.signal, onEvent: (event) => { if (event.type === 'delta') controller.abort(); } }));
    await assert.rejects(pending, (error: { code?: string }) => error.code === 'cancelled');
  });

  it('IA apagada o sin configurar: error claro, nunca una respuesta simulada', async () => {
    const off = setup({ env: { AI_ENABLED: 'false' } });
    await assert.rejects(ask(base(off, '¿Cuánto patrimonio tengo?')), (error: { code?: string }) => error.code === 'disabled');
    const bare = setup({ env: { AI_DEMO: 'false' } });
    await assert.rejects(ask(base(bare, '¿Cuánto patrimonio tengo?')), (error: { code?: string }) => error.code === 'not_configured');
  });
});

export type { RunInput };
