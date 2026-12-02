/**
 * MACROFASE 04 (A.8) — Pruebas del AI Gateway con el proveedor simulado y adaptadores con `fetch` falso.
 * Ninguna prueba sale a la red ni gasta dinero.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBudgetLedger } from './budget.js';
import { CATALOG_DATA, catalogProblems, priceOn, type ModelEntry } from './catalog.js';
import { DEFAULT_LIMITS, readAiConfig, type AiConfig } from './config.js';
import { costMicro } from './cost.js';
import { resolveEntitlement, type PlanKey } from './entitlements.js';
import { AiError } from './errors.js';
import { AiGateway, type RunInput } from './gateway.js';
import { AnthropicProvider } from './providers/anthropic.js';
import type { FetchLike } from './providers/http.js';
import { MockProvider } from './providers/mock.js';
import { OpenAiProvider } from './providers/openai.js';
import { redact } from './redact.js';
import { route } from './router.js';
import type { AiProvider, ProviderRequest } from './types.js';
import { MemoryUsageSink } from './usage.js';

const base = (overrides: Partial<AiConfig> = {}): AiConfig => ({ ...readAiConfig({ NODE_ENV: 'test', AI_ENABLED: 'true', AI_DEMO: 'true' }), timeoutMs: 2_000, ...overrides });

function setup(options: { config?: Partial<AiConfig>; plan?: PlanKey; consent?: boolean; providers?: Record<string, AiProvider>; models?: ModelEntry[] } = {}) {
  const config = base(options.config);
  const mock = new MockProvider(config.demo);
  const ledger = new MemoryBudgetLedger();
  const usage = new MemoryUsageSink();
  const plans = new Map<string, PlanKey>();
  const gateway = new AiGateway({
    config,
    models: options.models ?? CATALOG_DATA,
    providers: { mock, ...(options.providers || {}) },
    ledger,
    usage,
    entitlement: async (userId) => resolveEntitlement({ plan: plans.get(userId) ?? options.plan ?? 'intelligence' }, config.limits, new Date()),
    consent: async () => options.consent ?? true,
    now: () => new Date('2026-12-02T10:00:00Z'),
  });
  return { gateway, mock, ledger, usage, plans, config };
}

const ask = (overrides: Partial<RunInput> = {}): RunInput => ({
  userId: 'u1', feature: 'assistant', task: 'assistant', system: 'Eres el asistente de Balance.',
  messages: [{ role: 'user', content: [{ type: 'text', text: '¿Cuánto patrimonio tengo?' }] }],
  sensitivity: 'personal-financial', ...overrides,
});

test('catálogo: válido, con fuente y fecha en cada precio, y precio por fecha de vigencia', () => {
  assert.deepEqual(catalogProblems(CATALOG_DATA), []);
  const flash = CATALOG_DATA.find((model) => model.key === 'gemini-flash') as ModelEntry;
  assert.equal(priceOn(flash, '2026-12-31')?.input, 0.75);
  assert.equal(priceOn(flash, '2027-01-01')?.input, 1.5);
  assert.equal(priceOn(flash, '2026-01-01'), null, 'antes de la primera vigencia: coste desconocido');
  assert.ok(catalogProblems([{ key: 'x', provider: 'nadie', tier: 'top', apiModel: '', maxInputTokens: 0, maxOutputTokens: 1, prices: [{ from: 'ayer', input: -1, output: 1, currency: 'EUR' }] }]).length >= 4);
});

test('coste: micro-USD exactos y redondeo hacia arriba', () => {
  const sonnet = priceOn(CATALOG_DATA.find((model) => model.key === 'claude-sonnet') as ModelEntry, '2026-12-02')!;
  // 1.000 de entrada × 2 $/M + 500 de salida × 10 $/M = 0,002 + 0,005 = 0,007 $ = 7.000 µUSD
  assert.equal(costMicro({ input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0 }, sonnet), 7_000);
  assert.equal(costMicro({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, sonnet), 2);
});

test('routing: económico para clasificar, estándar para el asistente, nada para cálculos y notificaciones, prohibido recomendar', () => {
  const all = CATALOG_DATA.map((model) => ({ ...model, status: 'enabled' as const }));
  const usable = (model: ModelEntry) => model.provider === 'anthropic';
  const ctx = { models: all, usable, day: '2026-12-02', sensitivity: 'personal-financial' as const, stream: true };
  const classify = route('classify', ctx);
  assert.equal(classify.kind === 'model' && classify.model.key, 'claude-haiku');
  const assistant = route('assistant', ctx);
  assert.equal(assistant.kind === 'model' && assistant.model.key, 'claude-sonnet');
  const analysis = route('analysis', ctx);
  assert.equal(analysis.kind === 'model' && analysis.model.key, 'claude-opus');
  assert.equal(route('finance-calc', ctx).kind, 'deterministic');
  assert.equal(route('traditional-notification', ctx).kind, 'none');
  assert.equal(route('personal-recommendation', ctx).kind, 'forbidden');
  // Sin un modelo avanzado disponible, el análisis NO baja a uno estándar: falla.
  const noAdvanced = route('analysis', { ...ctx, models: all.filter((model) => model.tier !== 'advanced') });
  assert.equal(noAdvanced.kind, 'unavailable');
});

test('simulado: responde, marca demostración, registra consumo a coste cero y concilia la reserva', async () => {
  const { gateway, usage, ledger } = setup();
  const result = await gateway.run(ask());
  assert.equal(result.demo, true);
  assert.equal(result.provider, 'mock');
  assert.ok(result.text.startsWith('Modo demostración'));
  assert.equal(usage.rows.length, 1);
  assert.equal(usage.rows[0].estimatedMicro, 0);
  assert.equal(usage.rows[0].demo, true);
  assert.equal(ledger.open(), 0);
  assert.equal(ledger.peek('u:u1:r:2026-12-02'), 1, 'la ejecución cuenta en la cuota diaria');
});

test('kill switch, funcionalidad apagada, sin plan, sin configurar y tareas sin modelo', async () => {
  await assert.rejects(setup({ config: { enabled: false } }).gateway.run(ask()), (error: AiError) => error.code === 'disabled');
  await assert.rejects(setup({ config: { disabledFeatures: ['assistant'] } }).gateway.run(ask()), (error: AiError) => error.code === 'feature_disabled');
  await assert.rejects(setup({ plan: 'basic' }).gateway.run(ask()), (error: AiError) => error.code === 'not_entitled');
  await assert.rejects(setup({ config: { demo: false } }).gateway.run(ask()), (error: AiError) => error.code === 'not_configured');
  const { gateway, usage } = setup();
  await assert.rejects(gateway.run(ask({ task: 'finance-calc' })), (error: AiError) => error.code === 'deterministic_task');
  await assert.rejects(gateway.run(ask({ task: 'traditional-notification' })), (error: AiError) => error.code === 'deterministic_task');
  await assert.rejects(gateway.run(ask({ task: 'personal-recommendation' })), (error: AiError) => error.code === 'forbidden_task');
  assert.equal(usage.rows.length, 0, 'nada de lo rechazado llega a un proveedor');
});

test('respuesta estructurada: válida pasa; inválida se descarta como invalid_response', async () => {
  const schema = { type: 'object' as const, required: ['title'], properties: { title: { type: 'string' as const, maxLength: 80 } } };
  const ok = setup();
  const result = await ok.gateway.run(ask({ task: 'notification-enrich', feature: 'smart-notice', schema }));
  assert.deepEqual(result.structured, { title: 'demostración' });
  const bad = setup();
  bad.mock.script = ['invalid'];
  await assert.rejects(bad.gateway.run(ask({ task: 'notification-enrich', feature: 'smart-notice', schema })), (error: AiError) => error.code === 'invalid_response');
  assert.equal(bad.usage.rows[0].error, 'invalid_response');
  assert.equal(bad.ledger.open(), 0);
});

test('reintento: un fallo transitorio se reintenta una vez; dos seguidos fallan sin bucles', async () => {
  const once = setup();
  once.mock.script = ['rate_limited'];
  const result = await once.gateway.run(ask());
  assert.equal(result.attempts, 2);
  assert.deepEqual(once.usage.rows.map((row) => row.status), ['error', 'ok']);
  const twice = setup();
  twice.mock.script = ['unavailable', 'unavailable', 'unavailable'];
  await assert.rejects(twice.gateway.run(ask()), (error: AiError) => error.code === 'provider_unavailable');
  assert.equal(twice.mock.calls.length, 2, 'como mucho un reintento');
  assert.equal(twice.ledger.open(), 0, 'sin reservas colgadas');
  // Un error que no es transitorio (p. ej. petición rechazada) no se reintenta.
  let calls = 0;
  const rejecting: AiProvider = { id: 'anthropic', demo: false, configured: () => true, generate: async () => { calls += 1; throw new AiError('bad_request', '400'); } };
  const fatal = setup({ config: { demo: false }, providers: { anthropic: rejecting } });
  await assert.rejects(fatal.gateway.run(ask()), (error: AiError) => error.code === 'bad_request');
  assert.equal(calls, 1);
});

test('timeout y cancelación: cortan la llamada, se registran y liberan la concurrencia', async () => {
  const slow = setup({ config: { timeoutMs: 50 } });
  slow.mock.script = ['hang', 'hang'];
  await assert.rejects(slow.gateway.run(ask()), (error: AiError) => error.code === 'timeout');
  assert.ok(slow.usage.rows.every((row) => row.error === 'timeout'));
  const cancel = setup();
  cancel.mock.script = ['hang'];
  const controller = new AbortController();
  const pending = cancel.gateway.run(ask({ signal: controller.signal }));
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error: AiError) => error.code === 'cancelled');
  assert.equal(cancel.usage.rows[0].status, 'cancelled');
  assert.equal(cancel.mock.calls.length, 1, 'cancelar no reintenta');
  // La concurrencia se liberó: la siguiente pasa.
  const next = await cancel.gateway.run(ask());
  assert.equal(next.demo, true);
});

test('streaming: los trozos llegan en orden y forman el texto final', async () => {
  const { gateway } = setup();
  const chunks: string[] = [];
  const result = await gateway.run(ask({ stream: true, onEvent: (event) => { if (event.type === 'text') chunks.push(event.text); } }));
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), result.text);
});

/** Proveedor «de pago» falso: responde con el uso que se le diga. */
class PaidFake implements AiProvider {
  id = 'anthropic' as const;
  readonly demo = false;
  calls = 0;
  wait = 0;
  usage = { input: 1_000, output: 400, cacheRead: 0, cacheWrite: 0 };
  configured() { return true; }
  async generate(request: ProviderRequest) {
    this.calls += 1;
    if (this.wait) await new Promise((resolve) => setTimeout(resolve, this.wait));
    return { text: 'ok', toolCalls: [], usage: this.usage, stopReason: 'end' as const, model: request.model };
  }
}

test('presupuesto: reserva el peor caso, concilia con el real y corta al agotarse', async () => {
  const paid = new PaidFake();
  const limits = { ...DEFAULT_LIMITS, userDailyUsd: 0.03, featureDailyUsd: { ...DEFAULT_LIMITS.featureDailyUsd, assistant: 1 } };
  const { gateway, ledger } = setup({ config: { demo: false, limits }, providers: { anthropic: paid } });
  const first = await gateway.run(ask());
  // Sonnet: 1.000 × 2 + 400 × 10 = 6.000 µUSD reales (la reserva fue mayor y se devolvió el sobrante).
  assert.equal(first.estimatedMicro, 6_000);
  assert.equal(ledger.peek('u:u1:d:2026-12-02'), 6_000);
  // Siguientes llamadas hasta que el peor caso ya no cabe: se rechaza sin llamar.
  let refused: AiError | null = null;
  for (let i = 0; i < 10 && !refused; i += 1) {
    try { await gateway.run(ask()); } catch (error) { refused = error as AiError; }
  }
  assert.equal(refused?.code, 'quota_exhausted');
  assert.ok(ledger.peek('u:u1:d:2026-12-02') <= 30_000, 'nunca se pasa del límite diario');
});

test('presupuesto: peticiones concurrentes no pasan juntas el límite (reserva previa)', async () => {
  const paid = new PaidFake();
  paid.wait = 30;
  const limits = { ...DEFAULT_LIMITS, concurrentPerUser: 10, userDailyUsd: 0.02, featureDailyUsd: { ...DEFAULT_LIMITS.featureDailyUsd, assistant: 1 } };
  const { gateway, ledger } = setup({ config: { demo: false, limits }, providers: { anthropic: paid } });
  const settled = await Promise.allSettled(Array.from({ length: 8 }, () => gateway.run(ask())));
  const ok = settled.filter((row) => row.status === 'fulfilled').length;
  assert.ok(ok >= 1 && ok < 8, `pasaron ${ok}`);
  assert.equal(paid.calls, ok, 'solo llegan al proveedor las que reservaron');
  assert.ok(ledger.peek('u:u1:d:2026-12-02') <= 20_000);
  assert.equal(ledger.open(), 0);
});

test('presupuesto global agotado, cuota de ejecuciones y concurrencia por usuario', async () => {
  const paid = new PaidFake();
  const global = setup({ config: { demo: false, limits: { ...DEFAULT_LIMITS, globalDailyUsd: 0.001 } }, providers: { anthropic: paid } });
  await assert.rejects(global.gateway.run(ask()), (error: AiError) => error.code === 'budget_exhausted');
  assert.equal(paid.calls, 0);
  const runs = setup({ config: { limits: { ...DEFAULT_LIMITS, userDailyRuns: 2 } } });
  await runs.gateway.run(ask());
  await runs.gateway.run(ask());
  await assert.rejects(runs.gateway.run(ask()), (error: AiError) => error.code === 'quota_exhausted');
  const busy = setup({ config: { limits: { ...DEFAULT_LIMITS, concurrentPerUser: 1 } } });
  busy.mock.delayMs = 20;
  const results = await Promise.allSettled([busy.gateway.run(ask({ stream: true, onEvent: () => undefined })), busy.gateway.run(ask())]);
  assert.equal(results.filter((row) => row.status === 'rejected' && (row.reason as AiError).code === 'too_many_concurrent').length, 1);
});

test('aislamiento: el presupuesto y la cuota de un usuario no afectan a otro', async () => {
  const { gateway, ledger } = setup({ config: { limits: { ...DEFAULT_LIMITS, userDailyRuns: 1 } } });
  await gateway.run(ask({ userId: 'a' }));
  await assert.rejects(gateway.run(ask({ userId: 'a' })), (error: AiError) => error.code === 'quota_exhausted');
  await gateway.run(ask({ userId: 'b' }));
  assert.equal(ledger.peek('u:a:r:2026-12-02'), 1);
  assert.equal(ledger.peek('u:b:r:2026-12-02'), 1);
});

test('coste desconocido: un modelo de pago sin precio vigente no se usa', async () => {
  const models = CATALOG_DATA.map((model) => (model.provider === 'anthropic' ? { ...model, prices: [{ ...model.prices[0], from: '2030-01-01' }] } : model));
  const paid = new PaidFake();
  const { gateway } = setup({ config: { demo: false }, providers: { anthropic: paid }, models });
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'cost_unknown');
  assert.equal(paid.calls, 0);
});

test('presupuesto no comprobable: si el registro falla, no hay llamada de pago', async () => {
  const paid = new PaidFake();
  const { gateway, ledger } = setup({ config: { demo: false }, providers: { anthropic: paid } });
  ledger.reserve = async () => { throw new Error('base de datos caída'); };
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'budget_unverifiable');
  assert.equal(paid.calls, 0);
});

test('consentimiento: datos personales a un proveedor externo exigen consentimiento', async () => {
  const paid = new PaidFake();
  const { gateway } = setup({ config: { demo: false }, providers: { anthropic: paid }, consent: false });
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'no_consent');
  assert.equal(paid.calls, 0);
  // Contenido público (sin datos personales) no lo necesita.
  await gateway.run(ask({ sensitivity: 'public' }));
  assert.equal(paid.calls, 1);
});

test('proveedor deshabilitado y cortacircuitos: tras fallos seguidos deja de llamar', async () => {
  const off = setup({ config: { demo: false, disabledProviders: ['anthropic'] }, providers: { anthropic: new PaidFake() } });
  await assert.rejects(off.gateway.run(ask()), (error: AiError) => error.code === 'not_configured' || error.code === 'no_model');
  let calls = 0;
  const failing: AiProvider = { id: 'anthropic', demo: false, configured: () => true, generate: async () => { calls += 1; throw Object.assign(new Error('caído'), { status: 503 }); } };
  const { gateway } = setup({ config: { demo: false }, providers: { anthropic: failing } });
  for (let i = 0; i < 6; i += 1) await gateway.run(ask()).catch(() => undefined);
  const before = calls;
  await assert.rejects(gateway.run(ask()), (error: AiError) => error.code === 'no_model');
  assert.equal(calls, before, 'con el circuito abierto no se llama');
});

test('redacción: claves, IBAN, tarjetas, correos, teléfonos y documentos no salen del servidor', async () => {
  const text = 'Mi IBAN ES91 2100 0418 4502 0005 1332, tarjeta 4111 1111 1111 1111, correo ana@example.com, tel 612 345 678, DNI 12345678Z y clave sk-abcdefghijklmnop1234';
  const out = redact(text).text;
  for (const secret of ['2100 0418', '4111', 'ana@example.com', '612 345 678', '12345678Z', 'sk-abcdefghijklmnop1234']) assert.ok(!out.includes(secret), secret);
  const paid = new PaidFake();
  let seen = '';
  paid.generate = async (request) => { seen = JSON.stringify(request.messages); return { text: 'ok', toolCalls: [], usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: 'end', model: request.model }; };
  const { gateway } = setup({ config: { demo: false }, providers: { anthropic: paid } });
  await gateway.run(ask({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] }));
  assert.ok(!seen.includes('4111 1111') && !seen.includes('ana@example.com'));
});

test('demostración no se mezcla con lo real: con un proveedor real configurado, el simulado no se usa', async () => {
  const paid = new PaidFake();
  const { gateway } = setup({ providers: { anthropic: paid } });
  const result = await gateway.run(ask());
  assert.equal(result.demo, false);
  assert.equal(gateway.mode(), 'live');
});

test('estado: modo, plan, consentimiento y lo que queda de cuota sin exponer claves', async () => {
  const { gateway } = setup({ plan: 'basic' });
  const status = await gateway.status('u1');
  assert.equal(status.mode, 'demo');
  assert.equal(status.feature.assistant.available, false);
  assert.equal(status.feature.assistant.reason, 'not_entitled');
  assert.ok(!JSON.stringify(status).includes('key'));
});

test('entitlements: plan, capacidades revocadas, límites personalizados que no superan los globales y caducidad', () => {
  const now = new Date('2026-12-02T00:00:00Z');
  const trial = resolveEntitlement({ plan: 'intelligence-trial', revoke: ['ai.investment'], limits: { userDailyUsd: 0.01, globalDailyUsd: 999 } }, DEFAULT_LIMITS, now);
  assert.ok(trial.capabilities.includes('ai.assistant'));
  assert.ok(!trial.capabilities.includes('ai.investment'));
  assert.equal(trial.limits.userDailyUsd, 0.01);
  assert.equal(trial.limits.globalDailyUsd, DEFAULT_LIMITS.globalDailyUsd);
  const expired = resolveEntitlement({ plan: 'intelligence', until: new Date('2026-01-01') }, DEFAULT_LIMITS, now);
  assert.equal(expired.plan, 'basic');
  assert.equal(expired.expired, true);
  assert.equal(resolveEntitlement(null, DEFAULT_LIMITS, now, 'intelligence').source, 'dev');
  assert.equal(resolveEntitlement(null, DEFAULT_LIMITS, now, null).plan, 'basic');
});

test('configuración: apagado por defecto, sin plan de desarrollo en producción y límites inválidos ignorados', () => {
  const off = readAiConfig({});
  assert.equal(off.enabled, false);
  assert.equal(off.demo, false);
  assert.equal(readAiConfig({ NODE_ENV: 'production', AI_DEV_PLAN: 'intelligence' }).devPlan, null);
  const odd = readAiConfig({ AI_LIMITS: '{"userDailyUsd":-1,"userMonthlyUsd":"mucho","perRequestUsd":0.02}' });
  assert.equal(odd.limits.userDailyUsd, DEFAULT_LIMITS.userDailyUsd);
  assert.equal(odd.limits.userMonthlyUsd, DEFAULT_LIMITS.userMonthlyUsd);
  assert.equal(odd.limits.perRequestUsd, 0.02);
});

/** fetch falso que guarda la petición y devuelve lo que se le diga. */
function fakeFetch(status: number, payload: string | string[], headers: Record<string, string> = {}): FetchLike & { last?: { url: string; headers: Record<string, string>; body: string } } {
  const fn = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    fn.last = { url, headers: init.headers, body: init.body };
    const chunks = Array.isArray(payload) ? payload : null;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => (Array.isArray(payload) ? payload.join('') : payload),
      body: chunks ? new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } }) : null,
    };
  }) as FetchLike & { last?: { url: string; headers: Record<string, string>; body: string } };
  return fn;
}

const providerRequest = (overrides: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: 'claude-sonnet-5-5', system: 'sistema', messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }], maxOutputTokens: 100, stream: false, signal: new AbortController().signal, ...overrides,
});

test('adaptador Anthropic: sin clave no llama; con clave traduce petición, uso, herramientas y errores', async () => {
  const none = new AnthropicProvider({ version: '2023-06-01', fetch: fakeFetch(200, '{}') });
  assert.equal(none.configured(), false);
  await assert.rejects(none.generate(providerRequest()), (error: AiError) => error.code === 'not_configured');
  const fetcher = fakeFetch(200, JSON.stringify({ model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Hola' }, { type: 'tool_use', id: 't1', name: 'net_worth', input: { a: 1 } }], stop_reason: 'tool_use', usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 3 } }), { 'request-id': 'req_1' });
  const provider = new AnthropicProvider({ key: 'k-test', version: '2023-06-01', fetch: fetcher });
  const result = await provider.generate(providerRequest({ tools: [{ name: 'net_worth', description: 'd', parameters: { type: 'object', properties: {} } }] }));
  assert.equal(fetcher.last?.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(fetcher.last?.headers['x-api-key'], 'k-test');
  assert.equal(fetcher.last?.headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(fetcher.last?.body as string);
  assert.equal(body.tools[0].input_schema.type, 'object');
  assert.equal(result.text, 'Hola');
  assert.deepEqual(result.toolCalls, [{ id: 't1', name: 'net_worth', input: { a: 1 } }]);
  assert.deepEqual(result.usage, { input: 12, output: 7, cacheRead: 3, cacheWrite: 0 });
  assert.equal(result.stopReason, 'tool_use');
  await assert.rejects(new AnthropicProvider({ key: 'k', version: 'v', fetch: fakeFetch(429, 'lento') }).generate(providerRequest()), (error: AiError) => error.code === 'rate_limited');
  await assert.rejects(new AnthropicProvider({ key: 'k', version: 'v', fetch: fakeFetch(529, 'sobrecargado') }).generate(providerRequest()), (error: AiError) => error.code === 'provider_unavailable');
  await assert.rejects(new AnthropicProvider({ key: 'k', version: 'v', fetch: fakeFetch(200, 'no es json') }).generate(providerRequest()), (error: AiError) => error.code === 'invalid_response');
});

test('adaptador Anthropic: streaming SSE con texto, herramienta y uso', async () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":20,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hola "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"mundo"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t9","name":"spending","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"month\\":"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"2026-11\\"}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  // Partido en trozos que cortan eventos por la mitad.
  const joined = events.join('');
  const pieces = [joined.slice(0, 50), joined.slice(50, 333), joined.slice(333)];
  const provider = new AnthropicProvider({ key: 'k', version: 'v', fetch: fakeFetch(200, pieces) });
  const seen: string[] = [];
  const result = await provider.generate(providerRequest({ stream: true }), (event) => seen.push(event.type === 'text' ? event.text : `[${event.name}]`));
  assert.equal(result.text, 'Hola mundo');
  assert.deepEqual(result.toolCalls, [{ id: 't9', name: 'spending', input: { month: '2026-11' } }]);
  assert.deepEqual(result.usage, { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(seen, ['Hola ', 'mundo', '[spending]']);
});

test('adaptador OpenAI: traduce entrada, herramientas, uso con caché y errores', async () => {
  const fetcher = fakeFetch(200, JSON.stringify({ model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hola' }] }, { type: 'function_call', call_id: 'c1', name: 'budgets', arguments: '{"month":"2026-11"}' }], usage: { input_tokens: 100, output_tokens: 9, input_tokens_details: { cached_tokens: 40 } } }));
  const provider = new OpenAiProvider({ key: 'k-oa', fetch: fetcher });
  const result = await provider.generate(providerRequest({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }, { role: 'assistant', content: [{ type: 'tool_call', id: 'c0', name: 'x', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', id: 'c0', name: 'x', content: '{}' }] }] }));
  assert.equal(fetcher.last?.headers.authorization, 'Bearer k-oa');
  const body = JSON.parse(fetcher.last?.body as string);
  assert.deepEqual(body.input.map((item: { type?: string; role?: string }) => item.type || item.role), ['user', 'function_call', 'function_call_output']);
  assert.equal(body.store, false, 'no se guardan las respuestas en el proveedor');
  assert.equal(result.text, 'Hola');
  assert.deepEqual(result.toolCalls[0], { id: 'c1', name: 'budgets', input: { month: '2026-11' } });
  assert.deepEqual(result.usage, { input: 60, output: 9, cacheRead: 40, cacheWrite: 0 });
  await assert.rejects(new OpenAiProvider({ key: 'k', fetch: fakeFetch(500, 'x') }).generate(providerRequest()), (error: AiError) => error.code === 'provider_unavailable');
  assert.equal(new OpenAiProvider({ fetch: fetcher }).configured(), false);
});
