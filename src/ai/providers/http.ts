/**
 * Utilidades comunes de los adaptadores HTTP: `fetch` inyectable (las pruebas nunca llaman a la red), traducción de
 * estados HTTP a errores del gateway y lectura de eventos SSE.
 */
import { AiError } from '../errors.js';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
}>;

export function httpError(status: number, detail: string): AiError {
  if (status === 429) return new AiError('rate_limited', detail);
  if (status === 408 || status === 504) return new AiError('timeout', detail);
  if (status === 400 || status === 404 || status === 422) return new AiError('bad_request', detail);
  if (status === 413) return new AiError('too_large', detail);
  if (status === 401 || status === 403) return new AiError('not_configured', detail);
  if (status >= 500) return new AiError('provider_unavailable', detail);
  return new AiError('provider_error', detail);
}

/** Lee un cuerpo SSE y entrega cada evento `{ event, data }`. */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (block: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) onEvent(event, data.join('\n'));
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut = buffer.search(/\r?\n\r?\n/);
    while (cut >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, '');
      flush(block);
      cut = buffer.search(/\r?\n\r?\n/);
    }
  }
  if (buffer.trim()) flush(buffer);
}

/** Texto de error del proveedor recortado (sin eco de la petición). */
export async function errorDetail(response: { text(): Promise<string> }): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return '';
  }
}
