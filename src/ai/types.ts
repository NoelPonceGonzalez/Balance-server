/**
 * MACROFASE 04 (A) — Contrato común del AI Gateway. Independiente del proveedor: el resto de Balance solo habla con
 * `AiGateway` (gateway.ts) usando estos tipos; cada proveedor traduce a su API en `providers/`.
 *
 * Reglas: las credenciales viven solo en el servidor; el cliente nunca elige modelo ni instrucciones de sistema;
 * los cálculos financieros no pasan por un modelo (ver router.ts: tareas deterministas).
 */

export type ProviderId = 'mock' | 'anthropic' | 'openai' | 'gemini';

/** Capacidades que un modelo puede ofrecer y una tarea puede exigir. */
export type Capability = 'text' | 'structured' | 'streaming' | 'tools' | 'vision' | 'long-context';

/** Escalón de calidad: una tarea que exige `advanced` nunca baja en silencio a `economy`. */
export type Tier = 'economy' | 'standard' | 'advanced';

/** Funcionalidades de Balance que consumen IA (cuotas y costes se cuentan por funcionalidad). */
export const FEATURES = ['assistant', 'smart-notice', 'investment-insight', 'summary', 'classify'] as const;
export type Feature = (typeof FEATURES)[number];

/** Tipos de tarea: deciden modelo, modo determinista o ninguno (router.ts). */
export const TASKS = [
  'classify', 'summarize', 'assistant', 'analysis', 'notification-enrich', 'insight-explain',
  'finance-calc', 'traditional-notification', 'personal-recommendation',
] as const;
export type TaskKind = (typeof TASKS)[number];

/** Sensibilidad de lo que se envía. `personal-financial` exige consentimiento y redacción antes de salir. */
export type Sensitivity = 'public' | 'personal-financial';

export type AiPart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; content: string; isError?: boolean };

export interface AiMessage {
  role: 'user' | 'assistant';
  content: AiPart[];
}

/** Definición de herramienta tal como la ve el modelo. El esquema es JSON Schema (subconjunto). */
export interface AiToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface JsonSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: (string | number)[];
  description?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  maxItems?: number;
  additionalProperties?: boolean;
}

/** Petición ya resuelta (modelo elegido) que recibe un proveedor. */
export interface ProviderRequest {
  model: string;
  system: string;
  messages: AiMessage[];
  tools?: AiToolSpec[];
  /** Respuesta estructurada: el proveedor la pide si sabe; el gateway la valida siempre. */
  schema?: JsonSchema;
  maxOutputTokens: number;
  stream: boolean;
  signal: AbortSignal;
  /** MACROFASE 05 (I.4): marcar la parte fija (instrucciones y herramientas) para la caché del proveedor si la tiene. */
  cacheStatic?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type StopReason = 'end' | 'max_tokens' | 'tool_use' | 'refusal' | 'other';

export interface ProviderResult {
  text: string;
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  usage: TokenUsage;
  stopReason: StopReason;
  /** Identificador del modelo que respondió (puede ser una versión fechada). */
  model: string;
  /** Coste que informa el proveedor en la respuesta, si lo informa (USD). Casi ninguno lo hace. */
  reportedCostUsd?: number | null;
  /** Identificador de la petición en el proveedor, para soporte. */
  providerRequestId?: string | null;
}

/** Eventos de streaming hacia arriba. Nunca se emite texto que no venga del proveedor. */
export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string };

export interface AiProvider {
  id: ProviderId;
  /** true si tiene credenciales (o no las necesita) y no está deshabilitado. */
  configured(): boolean;
  /** true si el proveedor responde de verdad sin coste (solo el simulado). */
  readonly demo: boolean;
  generate(request: ProviderRequest, onEvent?: (event: StreamEvent) => void): Promise<ProviderResult>;
}

/** Categorías de error del gateway (se registran tal cual en el consumo). */
export const AI_ERROR_CODES = [
  'disabled', 'feature_disabled', 'not_entitled', 'no_consent', 'not_configured', 'no_model', 'forbidden_task',
  'deterministic_task', 'budget_exhausted', 'quota_exhausted', 'budget_unverifiable', 'cost_unknown', 'too_many_concurrent',
  'rate_limited', 'timeout', 'cancelled', 'provider_error', 'provider_unavailable', 'invalid_response', 'bad_request', 'too_large',
] as const;
export type AiErrorCode = (typeof AI_ERROR_CODES)[number];

/** Errores que pueden reintentarse una vez (si aún no se ha emitido nada). */
export const RETRYABLE: AiErrorCode[] = ['rate_limited', 'provider_unavailable', 'timeout'];
