/**
 * MACROFASE 04 (A.1) — Adaptador de la API de Mensajes de Anthropic (POST /v1/messages), con streaming SSE y
 * herramientas. Contrato comprobado el 2026-12-02 en https://platform.claude.com/docs/en/api/messages: campos de uso
 * (input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens), motivos de parada (end_turn,
 * max_tokens, tool_use, refusal…) y eventos de streaming (message_start, content_block_start/delta/stop,
 * message_delta, message_stop; deltas text_delta e input_json_delta). Cabecera de versión: MACROFASE 05 (I.2) comprobó
 * el 2026-12-03 en https://platform.claude.com/docs/en/api/versioning que la última es 2026-10-21 (se recomienda la
 * última); los cambios incompatibles (migration-2026-10-21: sin temperature/top_p/top_k, documentos solo en mensajes
 * del usuario, sin citas en mensajes del usuario) no afectan a este adaptador. Configurable con AI_ANTHROPIC_VERSION.
 * Sin clave no está configurado y nunca se llama. Las pruebas inyectan `fetch`.
 */
import { AiError } from '../errors.js';
import type { AiMessage, AiProvider, ProviderRequest, ProviderResult, StopReason, StreamEvent } from '../types.js';
import { errorDetail, httpError, readSse, type FetchLike } from './http.js';

const URL = 'https://api.anthropic.com/v1/messages';

function toAnthropic(messages: AiMessage[]) {
  return messages.map((message) => ({
    role: message.role,
    content: message.content.map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'tool_call') return { type: 'tool_use', id: part.id, name: part.name, input: part.input };
      return { type: 'tool_result', tool_use_id: part.id, content: part.content, ...(part.isError ? { is_error: true } : {}) };
    }),
  }));
}

const STOP: Record<string, StopReason> = { end_turn: 'end', stop_sequence: 'end', max_tokens: 'max_tokens', tool_use: 'tool_use', refusal: 'refusal' };

interface Block { type: 'text' | 'tool_use'; text: string; id?: string; name?: string; json: string }

export class AnthropicProvider implements AiProvider {
  id = 'anthropic' as const;
  readonly demo = false;
  private key: string | undefined;
  private version: string;
  private fetcher: FetchLike;
  private disabled: boolean;

  constructor(options: { key?: string; version: string; disabled?: boolean; fetch?: FetchLike }) {
    this.key = options.key;
    this.version = options.version;
    this.disabled = Boolean(options.disabled);
    this.fetcher = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  configured() {
    return Boolean(this.key) && !this.disabled;
  }

  async generate(request: ProviderRequest, onEvent?: (event: StreamEvent) => void): Promise<ProviderResult> {
    if (!this.configured()) throw new AiError('not_configured', 'anthropic sin clave');
    const stream = request.stream && Boolean(onEvent);
    const systemText = request.schema
      ? `${request.system}\n\nResponde solo con un objeto JSON que cumpla este esquema, sin texto alrededor:\n${JSON.stringify(request.schema)}`
      : request.system;
    // MACROFASE 05 (I.4): con `cacheStatic`, la parte fija (herramientas e instrucciones) se marca para la caché de
    // 5 minutos (cache_control ephemeral; 2 de los 4 puntos permitidos). Por debajo del mínimo del modelo no se cachea
    // y no hay error. Sin temperature/top_p/top_k ni documentos o citas: compatible con 2023-06-01 y 2026-10-21.
    const cache = request.cacheStatic ? { cache_control: { type: 'ephemeral' } } : {};
    const tools = request.tools?.map((tool, index, all) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters, ...(index === all.length - 1 ? cache : {}) }));
    const body = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      system: request.cacheStatic ? [{ type: 'text', text: systemText, ...cache }] : systemText,
      messages: toAnthropic(request.messages),
      ...(tools?.length ? { tools } : {}),
      ...(stream ? { stream: true } : {}),
    };
    const response = await this.fetcher(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.key as string, 'anthropic-version': this.version },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    if (!response.ok) throw httpError(response.status, `anthropic ${response.status}: ${await errorDetail(response)}`);
    const requestId = response.headers.get('request-id');
    if (!stream) return this.fromJson(await response.text(), requestId);
    if (!response.body) throw new AiError('invalid_response', 'anthropic: streaming sin cuerpo');
    const blocks: Block[] = [];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let stop: StopReason = 'other';
    let model = request.model;
    let failure: AiError | null = null;
    await readSse(response.body, (event, data) => {
      let payload: Record<string, any>;
      try { payload = JSON.parse(data); } catch { return; }
      switch (payload.type ?? event) {
        case 'message_start': {
          const message = payload.message || {};
          model = message.model || model;
          usage.input = message.usage?.input_tokens ?? 0;
          usage.cacheRead = message.usage?.cache_read_input_tokens ?? 0;
          usage.cacheWrite = message.usage?.cache_creation_input_tokens ?? 0;
          usage.output = message.usage?.output_tokens ?? 0;
          break;
        }
        case 'content_block_start': {
          const block = payload.content_block || {};
          blocks[payload.index] = { type: block.type === 'tool_use' ? 'tool_use' : 'text', text: block.text || '', id: block.id, name: block.name, json: '' };
          if (block.type === 'tool_use') onEvent?.({ type: 'tool_call', name: block.name });
          break;
        }
        case 'content_block_delta': {
          const block = blocks[payload.index];
          const delta = payload.delta || {};
          if (!block) break;
          if (delta.type === 'text_delta') { block.text += delta.text; onEvent?.({ type: 'text', text: delta.text }); }
          else if (delta.type === 'input_json_delta') block.json += delta.partial_json || '';
          break;
        }
        case 'message_delta':
          stop = STOP[payload.delta?.stop_reason] ?? 'other';
          if (payload.usage?.output_tokens != null) usage.output = payload.usage.output_tokens;
          break;
        case 'error':
          failure = new AiError(payload.error?.type === 'overloaded_error' ? 'provider_unavailable' : 'provider_error', `anthropic stream: ${payload.error?.type || 'error'}`);
          break;
      }
    });
    if (failure) throw failure;
    return {
      text: blocks.filter((block) => block?.type === 'text').map((block) => block.text).join(''),
      toolCalls: blocks.filter((block) => block?.type === 'tool_use').map((block) => ({ id: block.id as string, name: block.name as string, input: parseInput(block.json) })),
      usage,
      stopReason: stop,
      model,
      providerRequestId: requestId,
    };
  }

  private fromJson(raw: string, requestId: string | null): ProviderResult {
    let data: Record<string, any>;
    try { data = JSON.parse(raw); } catch { throw new AiError('invalid_response', 'anthropic: JSON no válido'); }
    if (!Array.isArray(data.content)) throw new AiError('invalid_response', 'anthropic: sin contenido');
    return {
      text: data.content.filter((block: any) => block.type === 'text').map((block: any) => String(block.text || '')).join(''),
      toolCalls: data.content.filter((block: any) => block.type === 'tool_use').map((block: any) => ({ id: String(block.id), name: String(block.name), input: block.input && typeof block.input === 'object' ? block.input : {} })),
      usage: { input: data.usage?.input_tokens ?? 0, output: data.usage?.output_tokens ?? 0, cacheRead: data.usage?.cache_read_input_tokens ?? 0, cacheWrite: data.usage?.cache_creation_input_tokens ?? 0 },
      stopReason: STOP[data.stop_reason] ?? 'other',
      model: String(data.model || ''),
      providerRequestId: requestId,
    };
  }
}

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}
