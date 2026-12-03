/**
 * MACROFASE 05 (I) — Ampliación del gateway: estados inciertos y conciliación (nunca se libera lo que pudo cobrarse),
 * permiso por proveedor, caché de instrucciones de Anthropic, adaptador de Gemini, peor caso con escritura en caché,
 * resultados de herramientas compactos y cambio de periodo. Sin red ni coste: proveedores falsos y `fetch` falso.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBudgetLedger } from './budget.js';
import { CATALOG_DATA, priceOn, type ModelEntry } from './catalog.js';
import { DEFAULT_LIMITS, readAiConfig, type AiConfig } from './config.js';
import { compactToolResult } from './context/compact.js';
import { costMicro, worstCaseMicro } from './cost.js';
import { resolveEntitlement } from './entitlements.js';
import { AiError } from './errors.js';
import { AiGateway, type RunInput } from './gateway.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { GeminiProvider } from './providers/gemini.js';
import { httpError, type FetchLike } from './providers/http.js';
import { MockProvider } from './providers/mock.js';
import type { AiProvider, ProviderId, ProviderRequest, StreamEvent } from './types.js';
import { MemoryUsageSink } from './usage.js';

type Behaviour = 'ok' | 'network' | 'http503' | 'hang' | 'stream-cut' | 'garbage' | 'http400';

class Scripted implements AiProvider {
  readonly demo = false;
  calls = 0;
  requests: ProviderRequest[] = [];
  script: Behaviour[] = [];
  id: ProviderId;
  constructor(id: ProviderId = 'anthropic') { this.id = id; }
  configured() { return true; }
  async generate(request: ProviderRequest, onEvent?: (event: StreamEvent) => void) {
    this.calls += 1;
    this.requests.push(request);
    const step = this.script.shift() ?? 'ok';
    if (step === 'network') throw new TypeError('fetch failed: ECONNRESET');
    if (step === 'http503') throw httpError(503, 'overloaded');
    if (step === 'http400') throw httpError(400, 'bad');
    if (step === 'garbage') throw new AiError('invalid_response', 'JSON no válido');
    if (step === 'hang') await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    if (step === 'stream-cut') { onEvent?.({ type: 'text', text: 'Tu patrimonio es' }); throw new TypeError('terminated'); }
    return { text: 'ok', toolCalls: [], usage: { input: 1_000, output: 400, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end' as const, model: request.model };
  }
}

function setup(options: { config?: Partial<AiConfig>; consented?: ProviderId[] | null; now?: () => Date; provider?: Scripted } = {}) {
  const config: AiConfig = { ...readAiConfig({ NODE_ENV: 'test', AI_ENABLED: 'true', AI_DEMO: 'false' }), timeoutMs: 80, ...options.config };
  const provider = options.provider ?? new Scripted();
  const ledger = new MemoryBudgetLedger();
  const usage = new MemoryUsageSink();
  const gateway = new AiGateway({
    config,
    models: CATALOG_DATA,
    providers: { mock: new MockProvider(false), [provider.id]: provider },
    ledger,
    usage,
    entitlement: async () => resolveEntitlement({ plan: 'intelligence' }, config.limits, new Date()),
    consent: async () => true,
    ...(options.consented === null ? {} : { consentedProviders: async () => options.consented ?? ['anthropic', 'openai', 'gemini'] }),
    now: options.now ?? (() => new Date('2026-12-02T10:00:00Z')),
  });
  return { gateway, provider, ledger, usage, config };
}

const ask = (overrides: Partial<RunInput> = {}): RunInput => ({
  userId: 'u1', feature: 'assistant', task: 'assistant', system: 'Eres el asistente de Balance.',
  messages: [{ role: 'user', content: [{ type: 'text', text: '¿Cuánto patrimonio tengo?' }] }],
  sensitivity: 'personal-financial', ...overrides,
});
const DAY = 'u:u1:d:2026-12-02';

test('I.6 — corte de red tras enviar: la reserva no se libera, queda incierta con el peor caso y no se reintenta', async () => {
  const { gateway, provider, ledger, usage } = setup();
  provider.script = ['network'];
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'provider_error');
  assert.equal(provider.calls, 1, 'no se reintenta algo que pudo cobrarse');
  assert.equal(ledger.uncertainIds().length, 1);
  assert.equal(ledger.open(), 0);
  assert.ok(ledger.peek(DAY) > 0, 'el peor caso sigue contado');
  assert.equal(usage.rows[0].status, 'uncertain');
});

test('I.6 — error HTTP recibido (503): se libera y se reintenta una vez', async () => {
  const { gateway, provider, ledger, usage } = setup();
  provider.script = ['http503'];
  const result = await gateway.run(ask());
  assert.equal(result.attempts, 2);
  assert.equal(ledger.uncertainIds().length, 0);
  assert.deepEqual(usage.rows.map((row) => row.status), ['error', 'ok']);
  assert.equal(ledger.peek(DAY), costMicro({ input: 1_000, output: 400, cacheRead: 0, cacheWrite: 0 }, priceOn(CATALOG_DATA.find((m) => m.key === 'claude-sonnet') as ModelEntry, '2026-12-02')!));
});

test('I.6 — 400 recibido: se libera y no se reintenta', async () => {
  const { gateway, provider, ledger } = setup();
  provider.script = ['http400'];
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'bad_request');
  assert.equal(provider.calls, 1);
  assert.equal(ledger.peek(DAY), 0);
  assert.equal(ledger.uncertainIds().length, 0);
});

test('I.6 — tiempo agotado y cancelación con proveedor de pago: inciertas, sin reintento', async () => {
  const slow = setup();
  slow.provider.script = ['hang', 'hang'];
  await assert.rejects(slow.gateway.run(ask()), (error: AiError) => error.code === 'timeout');
  assert.equal(slow.provider.calls, 1);
  assert.equal(slow.ledger.uncertainIds().length, 1);
  const cancel = setup({ config: { timeoutMs: 2_000 } });
  cancel.provider.script = ['hang'];
  const controller = new AbortController();
  const pending = cancel.gateway.run(ask({ signal: controller.signal }));
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error: AiError) => error.code === 'cancelled');
  assert.equal(cancel.ledger.uncertainIds().length, 1);
});

test('I.6 — flujo cortado tras el primer trozo y respuesta ilegible: inciertas y registradas', async () => {
  const cut = setup();
  cut.provider.script = ['stream-cut'];
  await assert.rejects(cut.gateway.run(ask({ stream: true, onEvent: () => undefined })));
  assert.equal(cut.ledger.uncertainIds().length, 1);
  const garbage = setup();
  garbage.provider.script = ['garbage'];
  await assert.rejects(garbage.gateway.run(ask()), (error: AiError) => error.code === 'invalid_response');
  assert.equal(garbage.ledger.uncertainIds().length, 1, 'antes se quedaba colgada sin registrar');
  assert.equal(garbage.usage.rows.length, 1);
  assert.equal(garbage.ledger.open(), 0);
});

test('I.6 — conciliar una incierta deja el coste confirmado (y solo una vez)', async () => {
  const { gateway, provider, ledger } = setup();
  provider.script = ['network'];
  await assert.rejects(gateway.run(ask()));
  const [id] = ledger.uncertainIds();
  assert.equal(await ledger.reconcile(id, 1_234), true);
  assert.equal(ledger.peek(DAY), 1_234);
  assert.equal(await ledger.reconcile(id, 0), false, 'no se concilia dos veces');
});

test('I.5 — permiso por proveedor: sin permiso para el elegido no se llama ni se cambia a otro', async () => {
  const none = setup({ consented: [] });
  await assert.rejects(none.gateway.run(ask()), (error: AiError) => error.code === 'no_consent');
  assert.equal(none.provider.calls, 0);
  const other = setup({ consented: ['openai'] });
  await assert.rejects(other.gateway.run(ask()), (error: AiError) => error.code === 'no_consent' || error.code === 'no_model');
  assert.equal(other.provider.calls, 0);
  const ok = setup({ consented: ['anthropic'] });
  assert.equal((await ok.gateway.run(ask())).provider, 'anthropic');
  // Datos públicos (sin datos personales): el permiso no aplica.
  const pub = setup({ consented: [] });
  assert.equal((await pub.gateway.run(ask({ sensitivity: 'public' }))).provider, 'anthropic');
});

test('I.4 — con herramientas se marca la parte fija para la caché; el peor caso cuenta la escritura en caché', async () => {
  const { gateway, provider } = setup();
  await gateway.run(ask({ tools: [{ name: 'net_worth', description: 'Patrimonio', parameters: { type: 'object', properties: {} } }] }));
  assert.equal(provider.requests[0].cacheStatic, true);
  await gateway.run(ask());
  assert.equal(provider.requests[1].cacheStatic, false);
  const sonnet = priceOn(CATALOG_DATA.find((m) => m.key === 'claude-sonnet') as ModelEntry, '2026-12-02')!;
  assert.equal(worstCaseMicro(1_000, 100, sonnet), costMicro({ input: 0, output: 100, cacheRead: 0, cacheWrite: 1_000 }, sonnet));
  assert.ok(worstCaseMicro(1_000, 100, sonnet) > costMicro({ input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 }, sonnet));
});

function fakeFetch(status: number, payload: string) {
  const fn = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    fn.last = { url, headers: init.headers, body: init.body };
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => payload, body: null };
  }) as FetchLike & { last?: { url: string; headers: Record<string, string>; body: string } };
  return fn;
}
const request = (overrides: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: 'claude-sonnet-5-5', system: 'sistema', messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }], maxOutputTokens: 100, stream: false, signal: new AbortController().signal, ...overrides,
});

test('I.2 — Anthropic: versión por defecto 2026-10-21, cache_control en instrucciones y última herramienta, sin temperature', async () => {
  assert.equal(readAiConfig({ NODE_ENV: 'test' }).anthropicVersion, '2026-10-21');
  const fetcher = fakeFetch(200, JSON.stringify({ model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 600, cache_read_input_tokens: 0 } }));
  const provider = new AnthropicProvider({ key: 'k', version: '2026-10-21', fetch: fetcher });
  const result = await provider.generate(request({ cacheStatic: true, tools: [{ name: 'a', description: 'a', parameters: { type: 'object', properties: {} } }, { name: 'b', description: 'b', parameters: { type: 'object', properties: {} } }] }));
  const body = JSON.parse(fetcher.last!.body);
  assert.equal(fetcher.last!.headers['anthropic-version'], '2026-10-21');
  assert.deepEqual(body.system, [{ type: 'text', text: 'sistema', cache_control: { type: 'ephemeral' } }]);
  assert.equal(body.tools[0].cache_control, undefined);
  assert.deepEqual(body.tools[1].cache_control, { type: 'ephemeral' });
  for (const banned of ['temperature', 'top_p', 'top_k']) assert.ok(!(banned in body), banned);
  assert.equal(result.usage.cacheWrite, 600);
  await provider.generate(request());
  assert.equal(typeof JSON.parse(fetcher.last!.body).system, 'string', 'sin caché: instrucciones como texto');
});

test('I.2 — Gemini: sin clave no llama; clave en cabecera (no en la URL), petición y uso traducidos, errores', async () => {
  const none = new GeminiProvider({ fetch: fakeFetch(200, '{}') });
  assert.equal(none.configured(), false);
  await assert.rejects(none.generate(request()), (error: AiError) => error.code === 'not_configured');
  const fetcher = fakeFetch(200, JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: 'Hola' }, { functionCall: { name: 'net_worth', args: { a: 1 } } }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5, toolUsePromptTokenCount: 2 },
    modelVersion: 'gemini-3.8-flash', responseId: 'r1',
  }));
  const provider = new GeminiProvider({ key: 'g-key', fetch: fetcher });
  const result = await provider.generate(request({
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }, { role: 'assistant', content: [{ type: 'tool_call', id: 'x', name: 'net_worth', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', id: 'x', name: 'net_worth', content: '{"v":1}' }] }],
    tools: [{ name: 'net_worth', description: 'd', parameters: { type: 'object', properties: { a: { type: 'number' } }, additionalProperties: false } }],
    schema: { type: 'object', properties: {} },
  }));
  assert.equal(fetcher.last!.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.ok(!fetcher.last!.url.includes('key='), 'la clave nunca va en la URL');
  assert.equal(fetcher.last!.headers['x-goog-api-key'], 'g-key');
  const body = JSON.parse(fetcher.last!.body);
  assert.equal(body.systemInstruction.parts[0].text.startsWith('sistema'), true);
  assert.deepEqual(body.contents.map((c: { role: string }) => c.role), ['user', 'model', 'user']);
  assert.deepEqual(body.contents[2].parts[0].functionResponse, { name: 'net_worth', response: { v: 1 } });
  assert.equal(body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(result.text, 'Hola');
  assert.equal(result.toolCalls[0].name, 'net_worth');
  assert.deepEqual(result.usage, { input: 62, output: 15, cacheRead: 40, cacheWrite: 0 });
  assert.equal(result.stopReason, 'tool_use');
  const limited = new GeminiProvider({ key: 'g', fetch: fakeFetch(429, 'quota') });
  await assert.rejects(limited.generate(request({ model: 'gemini-3.8-flash' })), (error: AiError) => error.code === 'rate_limited' && error.received);
  await assert.rejects(provider.generate(request({ model: '../x' })), (error: AiError) => error.code === 'bad_request');
});

test('I.2 — los modelos de Gemini siguen deshabilitados: con clave, el router no los elige', async () => {
  const gemini = new Scripted('gemini');
  const { gateway } = setup({ provider: gemini });
  await assert.rejects(gateway.run(ask({ task: 'summarize', feature: 'summary' })), (error: AiError) => error.code === 'no_model');
  assert.equal(gemini.calls, 0);
});

test('I.4 — resultado de herramienta compacto: sin vacíos ni moneda repetida; null de una cifra se conserva', () => {
  const full = { tool: 'net_worth', title: 'Patrimonio', asOf: '2026-12-02', currency: 'EUR', quality: 'alta', basis: 'confirmed', origin: [], unknowns: [], facts: [{ label: 'Neto', value: 1000, unit: 'EUR' }, { label: 'Deudas', value: null, unit: 'EUR' }], rows: [], note: '' };
  const compact = JSON.parse(compactToolResult(full));
  assert.equal(compact.currency, undefined);
  assert.equal(compact.origin, undefined);
  assert.equal(compact.note, undefined);
  assert.deepEqual(compact.facts, [{ label: 'Neto', value: 1000, unit: 'EUR' }, { label: 'Deudas', value: null, unit: 'EUR' }]);
  assert.ok(compactToolResult(full).length < JSON.stringify(full).length);
});

test('cambio de periodo: el consumo de un día y de un mes no pasa al siguiente', async () => {
  let now = new Date('2026-12-31T23:59:00Z');
  const { gateway, ledger } = setup({ now: () => now });
  await gateway.run(ask());
  const used = ledger.peek('u:u1:m:2026-12');
  assert.ok(used > 0);
  now = new Date('2027-01-01T00:01:00Z');
  await gateway.run(ask());
  assert.equal(ledger.peek('u:u1:m:2026-12'), used, 'diciembre no cambia');
  assert.equal(ledger.peek('u:u1:m:2027-01'), used, 'enero empieza de cero');
  assert.equal(ledger.peek('u:u1:d:2027-01-01'), used);
  assert.equal(DEFAULT_LIMITS.userMonthlyUsd > 0, true);
});
