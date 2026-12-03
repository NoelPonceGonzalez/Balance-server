/**
 * MACROFASE 05 (I.2) — Adaptador de la API Gemini (generateContent), sin streaming en esta versión (el catálogo no le
 * atribuye `streaming`). Contrato comprobado el 2026-12-03:
 *   · https://ai.google.dev/api/generate-content: POST v1beta/models/{model}:generateContent; `contents[]` con
 *     `role` user/model y `parts`; `systemInstruction`; `tools[].functionDeclarations`; `generationConfig`
 *     (`maxOutputTokens`, `responseMimeType`); respuesta `candidates[].content.parts`, `finishReason` (STOP,
 *     MAX_TOKENS, SAFETY…) y `usageMetadata` (promptTokenCount, cachedContentTokenCount, candidatesTokenCount,
 *     toolUsePromptTokenCount, thoughtsTokenCount).
 *   · https://aistudio.google.com/docs/api-key: la clave va en la cabecera `x-goog-api-key` (nunca en la URL).
 * Supuestos que verificar antes de activarlo (B042): que promptTokenCount incluye los tokens en caché y que los de
 * razonamiento (thoughtsTokenCount) se cobran como salida; aquí se cuentan así, que es lo prudente (no infravalora).
 * Solo el nivel de pago es apto para datos personales (el gratuito usa los datos para mejorar productos). Los modelos
 * Gemini siguen deshabilitados en el catálogo y sin GEMINI_API_KEY nunca se llama. Las pruebas inyectan `fetch`.
 */
import { AiError } from '../errors.js';
import type { AiMessage, AiProvider, ProviderRequest, ProviderResult, StopReason } from '../types.js';
import { errorDetail, httpError, type FetchLike } from './http.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function toContents(messages: AiMessage[]) {
  return messages.map((message) => ({
    role: message.role === 'assistant' ? 'model' : 'user',
    parts: message.content.map((part) => {
      if (part.type === 'text') return { text: part.text };
      if (part.type === 'tool_call') return { functionCall: { name: part.name, args: part.input } };
      let response: unknown;
      try { response = JSON.parse(part.content); } catch { response = { text: part.content }; }
      return { functionResponse: { name: part.name, response: response && typeof response === 'object' && !Array.isArray(response) ? response : { result: response } } };
    }),
  }));
}

const STOP: Record<string, StopReason> = { STOP: 'end', MAX_TOKENS: 'max_tokens', SAFETY: 'refusal', PROHIBITED_CONTENT: 'refusal', BLOCKLIST: 'refusal', SPII: 'refusal', RECITATION: 'refusal' };

/** Tipos JSON Schema → subconjunto OpenAPI que acepta `functionDeclarations` (sin `additionalProperties`). */
function toOpenApi(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(toOpenApi);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'additionalProperties' || key === '$schema') continue;
    out[key] = toOpenApi(value);
  }
  return out;
}

export class GeminiProvider implements AiProvider {
  id = 'gemini' as const;
  readonly demo = false;
  private key: string | undefined;
  private fetcher: FetchLike;
  private disabled: boolean;

  constructor(options: { key?: string; disabled?: boolean; fetch?: FetchLike }) {
    this.key = options.key;
    this.disabled = Boolean(options.disabled);
    this.fetcher = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  configured() {
    return Boolean(this.key) && !this.disabled;
  }

  async generate(request: ProviderRequest): Promise<ProviderResult> {
    if (!this.configured()) throw new AiError('not_configured', 'gemini sin clave');
    if (!/^[a-z0-9][a-z0-9.\-]*$/i.test(request.model)) throw new AiError('bad_request', 'gemini: modelo no válido');
    const system = request.schema ? `${request.system}\n\nResponde solo con un objeto JSON que cumpla este esquema:\n${JSON.stringify(request.schema)}` : request.system;
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: toContents(request.messages),
      generationConfig: { maxOutputTokens: request.maxOutputTokens, ...(request.schema ? { responseMimeType: 'application/json' } : {}) },
      ...(request.tools?.length ? { tools: [{ functionDeclarations: request.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: toOpenApi(tool.parameters) })) }] } : {}),
    };
    const response = await this.fetcher(`${BASE}/${request.model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key as string },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!response.ok) throw httpError(response.status, `gemini ${response.status}: ${await errorDetail(response)}`);
    let data: Record<string, any>;
    try { data = JSON.parse(await response.text()); } catch { throw new AiError('invalid_response', 'gemini: JSON no válido'); }
    const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts.filter((part) => typeof part.text === 'string' && part.thought !== true).map((part) => part.text).join('');
    const toolCalls = parts.filter((part) => part.functionCall).map((part, index) => ({
      id: `gemini-${index}-${String(part.functionCall.name)}`,
      name: String(part.functionCall.name),
      input: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
    }));
    const meta = data.usageMetadata || {};
    const cached = Number(meta.cachedContentTokenCount) || 0;
    const prompt = (Number(meta.promptTokenCount) || 0) + (Number(meta.toolUsePromptTokenCount) || 0);
    return {
      text,
      toolCalls,
      usage: { input: Math.max(0, prompt - cached), output: (Number(meta.candidatesTokenCount) || 0) + (Number(meta.thoughtsTokenCount) || 0), cacheRead: cached, cacheWrite: 0 },
      stopReason: toolCalls.length ? 'tool_use' : STOP[String(candidate?.finishReason)] ?? (candidate ? 'other' : 'refusal'),
      model: String(data.modelVersion || request.model),
      providerRequestId: typeof data.responseId === 'string' ? data.responseId : null,
    };
  }
}
