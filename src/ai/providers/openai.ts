/**
 * MACROFASE 04 (A.1) — Adaptador de la API Responses de OpenAI (POST /v1/responses), sin streaming en esta versión
 * (la respuesta llega de una vez; el catálogo no le atribuye `streaming`). Contrato comprobado el 2026-12-02 en
 * https://developers.openai.com/api/reference/resources/responses/methods/create: autenticación Bearer, `model`,
 * `input` (lista de elementos), herramientas de tipo función (`name`, `parameters`, `strict`, `description`) y uso
 * (usage.input_tokens, usage.output_tokens, usage.input_tokens_details.cached_tokens). Los campos `instructions` y
 * `max_output_tokens` no aparecían en el extracto revisado: verificar al activar. Sin clave nunca se llama.
 */
import { AiError } from '../errors.js';
import type { AiMessage, AiProvider, ProviderRequest, ProviderResult } from '../types.js';
import { errorDetail, httpError, type FetchLike } from './http.js';

const URL = 'https://api.openai.com/v1/responses';

function toInput(messages: AiMessage[]) {
  const items: Record<string, unknown>[] = [];
  for (const message of messages) {
    const texts = message.content.filter((part) => part.type === 'text') as { text: string }[];
    if (texts.length) items.push({ role: message.role, content: texts.map((part) => ({ type: message.role === 'user' ? 'input_text' : 'output_text', text: part.text })) });
    for (const part of message.content) {
      if (part.type === 'tool_call') items.push({ type: 'function_call', call_id: part.id, name: part.name, arguments: JSON.stringify(part.input) });
      if (part.type === 'tool_result') items.push({ type: 'function_call_output', call_id: part.id, output: part.content });
    }
  }
  return items;
}

export class OpenAiProvider implements AiProvider {
  id = 'openai' as const;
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
    if (!this.configured()) throw new AiError('not_configured', 'openai sin clave');
    const body = {
      model: request.model,
      instructions: request.schema ? `${request.system}\n\nResponde solo con un objeto JSON que cumpla este esquema:\n${JSON.stringify(request.schema)}` : request.system,
      input: toInput(request.messages),
      max_output_tokens: request.maxOutputTokens,
      store: false,
      ...(request.tools?.length ? { tools: request.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })) } : {}),
    };
    const response = await this.fetcher(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!response.ok) throw httpError(response.status, `openai ${response.status}: ${await errorDetail(response)}`);
    let data: Record<string, any>;
    try { data = JSON.parse(await response.text()); } catch { throw new AiError('invalid_response', 'openai: JSON no válido'); }
    const output: any[] = Array.isArray(data.output) ? data.output : [];
    const text = output.filter((item) => item.type === 'message').flatMap((item) => item.content || []).filter((part: any) => part.type === 'output_text').map((part: any) => String(part.text || '')).join('');
    const toolCalls = output.filter((item) => item.type === 'function_call').map((item) => {
      let input: Record<string, unknown> = {};
      try { const parsed = JSON.parse(item.arguments || '{}'); if (parsed && typeof parsed === 'object') input = parsed; } catch { /* argumentos no válidos: vacío */ }
      return { id: String(item.call_id || item.id), name: String(item.name), input };
    });
    const cached = data.usage?.input_tokens_details?.cached_tokens ?? 0;
    return {
      text,
      toolCalls,
      usage: { input: Math.max(0, (data.usage?.input_tokens ?? 0) - cached), output: data.usage?.output_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
      stopReason: toolCalls.length ? 'tool_use' : data.status === 'incomplete' ? 'max_tokens' : 'end',
      model: String(data.model || request.model),
      providerRequestId: response.headers.get('x-request-id'),
    };
  }
}
