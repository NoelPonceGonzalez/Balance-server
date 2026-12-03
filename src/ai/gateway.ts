/**
 * MACROFASE 04 (A) — AI Gateway. Único punto por el que Balance habla con un modelo. Orden de comprobaciones de cada
 * llamada (todas antes de gastar nada):
 *   1. interruptor general y funcionalidad (kill switch, AI_FEATURES_DISABLED);
 *   2. tipo de tarea: los cálculos y las notificaciones tradicionales no usan modelo; las recomendaciones
 *      personalizadas están prohibidas;
 *   3. capacidad del plan (entitlement) y consentimiento para datos personales;
 *   4. tamaño de la petición y topes de salida;
 *   5. elección de modelo (router.ts) entre los proveedores configurados con el circuito cerrado;
 *   6. precio vigente (sin precio no hay llamada de pago) y reserva del peor caso en todos los presupuestos;
 *   7. concurrencia;
 *   8. redacción de datos sensibles si sale del servidor;
 *   9. llamada con tiempo máximo y cancelación; un reintento como mucho y solo si aún no se ha emitido nada;
 *  10. validación de la respuesta (esquema si lo hay), registro del consumo y conciliación de la reserva; si la llamada
 *      pudo cobrarse sin saberse cuánto, la reserva queda incierta con el peor caso (MACROFASE 05, I.6).
 */
import { randomUUID } from 'crypto';
import { Breaker } from './breaker.js';
import { Concurrency, type BudgetLedger } from './budget.js';
import { priceOn, type ModelEntry } from './catalog.js';
import type { AiConfig } from './config.js';
import { costMicro, estimateInput, estimateTokens, MICRO, worstCaseMicro } from './cost.js';
import { FEATURE_CAPABILITY, hasCapability, type Entitlement } from './entitlements.js';
import { AiError, isAiError } from './errors.js';
import { redact, redactDeep } from './redact.js';
import { route, TASK_PROFILES } from './router.js';
import { parseJsonObject, schemaProblems } from './schema.js';
import { planView, type PlanView } from './plan-view.js';
import type { AiMessage, AiProvider, AiToolSpec, Feature, JsonSchema, ProviderId, ProviderResult, Sensitivity, StreamEvent, TaskKind, TokenUsage } from './types.js';
import { RETRYABLE } from './types.js';
import type { UsageSink } from './usage.js';

export interface GatewayDeps {
  config: AiConfig;
  models: ModelEntry[];
  providers: Partial<Record<ProviderId, AiProvider>>;
  ledger: BudgetLedger;
  usage: UsageSink;
  entitlement: (userId: string) => Promise<Entitlement>;
  /** Consentimiento del usuario para usar sus datos con un proveedor externo. */
  consent: (userId: string) => Promise<boolean>;
  /**
   * MACROFASE 05 (I.5): proveedores externos a los que el usuario dio su permiso (los que se le mostraron al darlo).
   * Sin esta función no se filtra (pruebas y modo demostración). Con datos personales nunca se cambia a un proveedor
   * que no esté en la lista, aunque el elegido falle.
   */
  consentedProviders?: (userId: string) => Promise<ProviderId[]>;
  /**
   * MACROFASE 05 (J): indicadores de administración en caliente (apagar todo, un proveedor o una función sin
   * reiniciar). Se leen con una caché corta. Si no se pueden leer, se aplica lo prudente: inteligencia apagada.
   */
  flags?: () => Promise<RuntimeFlags>;
  now?: () => Date;
  /** Día y mes del periodo de presupuesto (por defecto, UTC). */
  period?: (now: Date) => { day: string; month: string };
}

export interface RunInput {
  userId: string;
  feature: Feature;
  task: TaskKind;
  /** Instrucciones de sistema: SOLO del servidor (prompts.ts); nunca del cliente. */
  system: string;
  messages: AiMessage[];
  tools?: AiToolSpec[];
  schema?: JsonSchema;
  maxOutputTokens?: number;
  sensitivity: Sensitivity;
  stream?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  /** Para agrupar varias llamadas (rondas de herramientas) en una ejecución. */
  runId?: string;
  step?: number;
}

export interface RunResult extends ProviderResult {
  runId: string;
  provider: ProviderId;
  modelKey: string;
  demo: boolean;
  /** Micro-USD estimados con el catálogo. */
  estimatedMicro: number;
  /** Valor validado si se pidió esquema. */
  structured?: unknown;
  latencyMs: number;
  attempts: number;
}

export interface GatewayStatus {
  enabled: boolean;
  mode: 'off' | 'demo' | 'live' | 'not-configured';
  feature: Record<Feature, { available: boolean; reason: string | null }>;
  plan: string;
  capabilities: string[];
  consent: boolean;
  remaining: { dayUsd: number; monthUsd: number; runs: number };
}

export interface RuntimeFlags {
  off: boolean;
  providers: ProviderId[];
  features: Feature[];
}

const NO_FLAGS: RuntimeFlags = { off: false, providers: [], features: [] };
const FLAGS_TTL_MS = 30_000;

const utcPeriod = (now: Date) => ({ day: now.toISOString().slice(0, 10), month: now.toISOString().slice(0, 7) });

export class AiGateway {
  private deps: GatewayDeps;
  private breakers = new Map<ProviderId, Breaker>();
  private concurrency = new Concurrency();

  constructor(deps: GatewayDeps) {
    this.deps = deps;
  }

  private flagCache: { at: number; value: RuntimeFlags } | null = null;

  /** Indicadores de administración (caché de 30 s). Un fallo al leerlos apaga la inteligencia (fail-closed). */
  private async flags(): Promise<RuntimeFlags> {
    if (!this.deps.flags) return NO_FLAGS;
    const now = Date.now();
    if (this.flagCache && now - this.flagCache.at < FLAGS_TTL_MS) return this.flagCache.value;
    try {
      const value = await this.deps.flags();
      this.flagCache = { at: now, value };
      return value;
    } catch {
      return { off: true, providers: [], features: [] };
    }
  }

  private breaker(id: ProviderId) {
    let breaker = this.breakers.get(id);
    if (!breaker) { breaker = new Breaker(); this.breakers.set(id, breaker); }
    return breaker;
  }

  /** Modelos efectivos: los del catálogo con las habilitaciones de AI_MODELS_ENABLED. */
  private models(): ModelEntry[] {
    const extra = new Set(this.deps.config.enabledModels);
    return this.deps.models.map((model) => (extra.has(model.key) ? { ...model, status: 'enabled' as const } : model));
  }

  /** ¿Se puede usar este modelo ahora? Proveedor configurado, no deshabilitado y circuito cerrado. */
  private usable(model: ModelEntry): boolean {
    const { config, providers } = this.deps;
    if (config.disabledProviders.includes(model.provider)) return false;
    const provider = providers[model.provider];
    if (!provider || !provider.configured()) return false;
    // El simulado solo en modo demostración.
    if (provider.demo && !config.demo) return false;
    // Con algún proveedor real configurado, el simulado no se usa.
    if (provider.demo && this.liveConfigured()) return false;
    return this.breaker(model.provider).state() !== 'open';
  }

  private liveConfigured(): boolean {
    const { config, providers } = this.deps;
    return Object.values(providers).some((provider) => provider && !provider.demo && provider.configured() && !config.disabledProviders.includes(provider.id));
  }

  mode(): GatewayStatus['mode'] {
    if (!this.deps.config.enabled) return 'off';
    if (this.liveConfigured()) return 'live';
    return this.deps.config.demo ? 'demo' : 'not-configured';
  }

  async status(userId: string): Promise<GatewayStatus> {
    const now = (this.deps.now ?? (() => new Date()))();
    const { day, month } = (this.deps.period ?? utcPeriod)(now);
    const [entitlement, consent, used] = await Promise.all([this.deps.entitlement(userId), this.deps.consent(userId), this.deps.ledger.usage(userId, day, month)]);
    const mode = this.mode();
    const flags = await this.flags();
    const feature = {} as GatewayStatus['feature'];
    for (const key of Object.keys(FEATURE_CAPABILITY) as Feature[]) {
      const reason = mode === 'off' || flags.off ? 'disabled'
        : mode === 'not-configured' ? 'not_configured'
          : this.deps.config.disabledFeatures.includes(key) || flags.features.includes(key) || entitlement.disabledFeatures?.includes(key) ? 'feature_disabled'
            : !hasCapability(entitlement, FEATURE_CAPABILITY[key]) ? 'not_entitled'
              : null;
      feature[key] = { available: reason == null, reason };
    }
    const limits = entitlement.limits;
    return {
      enabled: this.deps.config.enabled,
      mode,
      feature,
      plan: entitlement.plan,
      capabilities: entitlement.capabilities,
      consent,
      remaining: {
        dayUsd: Math.max(0, limits.userDailyUsd - used.day / MICRO),
        monthUsd: Math.max(0, limits.userMonthlyUsd - used.month / MICRO),
        runs: Math.max(0, limits.userDailyRuns - used.runs),
      },
    };
  }

  /** MACROFASE 05 (J): vista del plan para el usuario (porcentajes de cupo, renovación y motivos; sin dólares). */
  async userPlan(userId: string): Promise<PlanView> {
    const now = (this.deps.now ?? (() => new Date()))();
    const { day, month } = (this.deps.period ?? utcPeriod)(now);
    const [status, entitlement, used] = await Promise.all([this.status(userId), this.deps.entitlement(userId), this.deps.ledger.usage(userId, day, month)]);
    return planView(entitlement, used, status.feature, now);
  }

  async run(input: RunInput): Promise<RunResult> {
    const { config, ledger } = this.deps;
    const runId = input.runId ?? randomUUID();
    const step = input.step ?? 1;
    if (!config.enabled) throw new AiError('disabled');
    if (config.disabledFeatures.includes(input.feature)) throw new AiError('feature_disabled');
    const profile = TASK_PROFILES[input.task];
    if (!profile) throw new AiError('bad_request', `tarea desconocida ${input.task}`);
    if (profile.mode === 'deterministic') throw new AiError('deterministic_task');
    if (profile.mode === 'none') throw new AiError('deterministic_task', 'notificación tradicional');
    if (profile.mode === 'forbidden') throw new AiError('forbidden_task');
    if (!input.system || !input.messages.length) throw new AiError('bad_request', 'petición vacía');
    const entitlement = await this.deps.entitlement(input.userId);
    if (!hasCapability(entitlement, FEATURE_CAPABILITY[input.feature])) throw new AiError('not_entitled');
    // MACROFASE 05 (J): apagado para este usuario o por un indicador de administración en caliente.
    if (entitlement.disabledFeatures?.includes(input.feature)) throw new AiError('feature_disabled');
    const flags = await this.flags();
    if (flags.off) throw new AiError('disabled');
    if (flags.features.includes(input.feature)) throw new AiError('feature_disabled');
    if (this.mode() === 'not-configured') throw new AiError('not_configured');
    const limits = entitlement.limits;
    const maxOutput = Math.min(input.maxOutputTokens ?? profile.maxOutput, profile.maxOutput, limits.maxOutputTokens);
    const inputTokens = estimateInput(input.system, input.messages, input.tools);
    if (inputTokens > limits.maxInputTokens) throw new AiError('too_large', `${inputTokens} tokens estimados`);
    const now = (this.deps.now ?? (() => new Date()))();
    const { day, month } = (this.deps.period ?? utcPeriod)(now);
    const allowed = input.sensitivity === 'personal-financial' && this.deps.consentedProviders ? new Set(await this.deps.consentedProviders(input.userId)) : null;
    const consented = (model: ModelEntry) => !allowed || this.deps.providers[model.provider]?.demo === true || allowed.has(model.provider);
    const permitted = (model: ModelEntry) => !flags.providers.includes(model.provider) && (!entitlement.allowedModels || entitlement.allowedModels.includes(model.key) || this.deps.providers[model.provider]?.demo === true);
    const decision = route(input.task, {
      models: this.models(),
      usable: (model) => this.usable(model) && permitted(model) && consented(model),
      day,
      sensitivity: input.sensitivity,
      stream: Boolean(input.stream),
      extraNeeds: input.schema ? ['structured'] : [],
    });
    if (decision.kind !== 'model') {
      // Hay un modelo capaz pero de un proveedor sin permiso: se dice, no se cambia de proveedor por la puerta de atrás.
      if (allowed && route(input.task, { models: this.models(), usable: (model) => this.usable(model) && permitted(model), day, sensitivity: input.sensitivity, stream: Boolean(input.stream), extraNeeds: input.schema ? ['structured'] : [] }).kind === 'model') {
        throw new AiError('no_consent', 'proveedor sin permiso del usuario');
      }
      throw new AiError('no_model', decision.reason);
    }
    const model = decision.model;
    const provider = this.deps.providers[model.provider] as AiProvider;
    // Datos personales hacia fuera: solo con consentimiento.
    if (!provider.demo && input.sensitivity === 'personal-financial' && !(await this.deps.consent(input.userId))) throw new AiError('no_consent');
    const price = priceOn(model, day);
    if (!price) throw new AiError('cost_unknown', model.key);
    const output = Math.min(maxOutput, model.maxOutputTokens);
    const worst = worstCaseMicro(inputTokens, output, price);
    if (!provider.demo && worst > limits.perRequestUsd * MICRO) throw new AiError('too_large', `peor caso ${worst} µUSD`);
    if (!this.concurrency.acquire(input.userId, limits)) throw new AiError('too_many_concurrent');
    // Redacción antes de salir del servidor (el simulado no sale, pero se redacta igual: mismo camino que en real).
    const messages = redactDeep(input.messages);
    const system = input.system;
    let attempts = 0;
    try {
      for (;;) {
        attempts += 1;
        // Reserva por intento: un reintento también tiene que caber en el presupuesto.
        let reservation: string;
        try {
          const reserved = await ledger.reserve({ userId: input.userId, feature: input.feature, amount: provider.demo ? 0 : worst, day, month, limits });
          if (!reserved.ok) throw new AiError(reserved.scope === 'user-runs' ? 'quota_exhausted' : reserved.scope.startsWith('global') ? 'budget_exhausted' : 'quota_exhausted', reserved.scope);
          reservation = reserved.id;
        } catch (error) {
          if (isAiError(error)) throw error;
          throw new AiError('budget_unverifiable', String((error as Error)?.message || error));
        }
        const started = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new AiError('timeout')), this.deps.config.timeoutMs);
        const onAbort = () => controller.abort(new AiError('cancelled'));
        input.signal?.addEventListener('abort', onAbort, { once: true });
        if (input.signal?.aborted) controller.abort(new AiError('cancelled'));
        let emitted = false;
        let emittedChars = 0;
        /** La reserva ya se concilió con el uso real (respuesta recibida y descartada por no cumplir el esquema). */
        let settled = false;
        const forward = (event: StreamEvent) => {
          if (event.type === 'text') { emitted = true; emittedChars += event.text.length; }
          input.onEvent?.(event);
        };
        try {
          const result = await provider.generate({ model: model.apiModel, system, messages, tools: input.tools, schema: input.schema, maxOutputTokens: output, stream: Boolean(input.stream), signal: controller.signal, cacheStatic: Boolean(input.tools?.length) }, forward);
          const latencyMs = Date.now() - started;
          const estimated = costMicro(result.usage, price);
          let structured: unknown;
          if (input.schema) {
            structured = parseJsonObject(result.text);
            const problems = structured === undefined ? ['no es JSON'] : schemaProblems(structured, input.schema);
            if (problems.length) {
              await this.record(input, runId, step, model, provider, result.usage, estimated, result.reportedCostUsd, latencyMs, 'error', 'invalid_response', true);
              await ledger.settle(reservation, provider.demo ? 0 : estimated);
              this.breaker(model.provider).success();
              settled = true;
              throw new AiError('invalid_response', problems.slice(0, 3).join('; '));
            }
          }
          await this.record(input, runId, step, model, provider, result.usage, estimated, result.reportedCostUsd, latencyMs, 'ok', null, true);
          await ledger.settle(reservation, provider.demo ? 0 : estimated);
          this.breaker(model.provider).success();
          return { ...result, runId, provider: model.provider, modelKey: model.key, demo: provider.demo, estimatedMicro: provider.demo ? 0 : estimated, structured, latencyMs, attempts };
        } catch (error) {
          if (settled) throw error;
          const latencyMs = Date.now() - started;
          const reason = controller.signal.reason;
          const failure: AiError = isAiError(reason) ? reason : isAiError(error) ? error : classify(error);
          // MACROFASE 05 (I.6): solo se libera si el proveedor contestó con un error HTTP (no generó nada) o si la
          // petición no llegó a salir. Cualquier otro fallo (red, tiempo agotado, cancelación, flujo cortado, respuesta
          // ilegible) pudo cobrarse: se queda el peor caso reservado y la reserva pasa a «incierta» para conciliarla.
          const notBilled = provider.demo || (!emitted && (failure.received || failure.code === 'not_configured'));
          if (notBilled) {
            await this.record(input, runId, step, model, provider, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0, null, latencyMs, failure.code === 'cancelled' ? 'cancelled' : 'error', failure.code, false);
            await ledger.release(reservation);
          } else {
            await this.record(input, runId, step, model, provider, { input: inputTokens, output: emitted ? Math.min(output, estimateTokens('x'.repeat(emittedChars))) : 0, cacheRead: 0, cacheWrite: 0 }, worst, null, latencyMs, 'uncertain', failure.code, false);
            await ledger.hold(reservation, failure.code);
          }
          if (['provider_unavailable', 'timeout', 'provider_error'].includes(failure.code)) this.breaker(model.provider).failure();
          // Reintento solo si el intento fallido no pudo cobrarse (o es la demostración): nunca dos cobros por una respuesta.
          const retry = notBilled && RETRYABLE.includes(failure.code) && !emitted && attempts < 2 && !input.signal?.aborted && this.breaker(model.provider).state() !== 'open';
          if (!retry) throw failure;
        } finally {
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onAbort);
        }
      }
    } finally {
      this.concurrency.release(input.userId);
    }
  }

  private async record(input: RunInput, runId: string, step: number, model: ModelEntry, provider: AiProvider, usage: TokenUsage, estimated: number, reportedUsd: number | null | undefined, latencyMs: number, status: 'ok' | 'error' | 'cancelled' | 'uncertain', error: import('./types.js').AiErrorCode | null, measured: boolean) {
    try {
      await this.deps.usage.record({
        runId, step, userId: input.userId, feature: input.feature, task: input.task, provider: model.provider, model: model.key,
        at: (this.deps.now ?? (() => new Date()))(),
        inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
        estimatedMicro: estimated, reportedMicro: reportedUsd != null ? Math.round(reportedUsd * MICRO) : null,
        measured, latencyMs, status, error, demo: provider.demo,
      });
    } catch {
      // El registro no puede tumbar la respuesta; la reserva ya protege el presupuesto.
    }
  }
}

function classify(error: unknown): AiError {
  const status = (error as { status?: number })?.status;
  if (status === 429) return new AiError('rate_limited');
  if (typeof status === 'number' && status >= 500) return new AiError('provider_unavailable', String(status));
  if ((error as Error)?.name === 'AbortError') return new AiError('cancelled');
  return new AiError('provider_error', String((error as Error)?.message || error).slice(0, 200));
}

/** Redacción de un texto suelto del usuario (para la pregunta antes de guardarla o enviarla). */
export const redactText = (text: string) => redact(text).text;
