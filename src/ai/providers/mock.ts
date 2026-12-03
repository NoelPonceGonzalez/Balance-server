/**
 * MACROFASE 04 (A.1) — Proveedor simulado. Funciona de verdad (herramientas, streaming, respuestas estructuradas,
 * uso de tokens) pero no sale del servidor ni cuesta nada. Todo lo que produce va marcado como demostración.
 *
 * Comportamiento (determinista):
 *   · con herramientas y sin resultados todavía: llama a las herramientas que encajan con la pregunta (palabras clave);
 *   · con resultados: redacta la respuesta solo con lo que devolvieron las herramientas (cifras incluidas tal cual);
 *   · con esquema: devuelve un JSON que cumple el esquema mínimo pedido.
 * Para pruebas se le puede programar un fallo (`script`).
 */
import { estimateInput, estimateTokens } from '../cost.js';
import type { AiMessage, AiProvider, ProviderRequest, ProviderResult, StreamEvent } from '../types.js';
import { amountFormat } from '../../domain/money-text.js';

export type MockFailure = 'rate_limited' | 'unavailable' | 'invalid' | 'hang' | 'error';

/** Palabras de la pregunta → herramienta que la contesta (solo si la herramienta existe en la petición). */
const ROUTES: [RegExp, string][] = [
  [/patrimonio|neto|tengo realmente|cu[aá]nto tengo/i, 'net_worth'],
  [/disponible|liquidez|efectivo|reservad/i, 'liquidity'],
  [/gast|restaurante|categor/i, 'spending'],
  [/ingres|cobr|n[oó]mina/i, 'income'],
  [/ahorr/i, 'savings'],
  [/presupuest/i, 'budgets'],
  [/objetiv|meta/i, 'goals'],
  [/invertid|invers|cartera|exposici|empresa|posici|rentab|ganado/i, 'portfolio'],
  [/deud|hipoteca|pr[eé]stamo/i, 'debts'],
  [/pr[oó]xim|calendario|vencim|fij/i, 'upcoming'],
  [/compartid|viaje|grupo/i, 'shared'],
  [/fiscal|renta|hacienda|dividend/i, 'tax_status'],
  [/si ahorro|si aument|si reduzco|si .* cae|si amortizo|si retiro|si saco|simula|qu[eé] pasar[ií]a/i, 'simulate'],
];

function lastUserText(messages: AiMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const text = message.content.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join(' ');
    if (text) return text;
  }
  return '';
}

function toolResults(messages: AiMessage[]) {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return [];
  return last.content.filter((part) => part.type === 'tool_result') as { type: 'tool_result'; name: string; content: string; isError?: boolean }[];
}

const number = (value: number, unit: string) => {
  const text = amountFormat({ minimumFractionDigits: unit === 'EUR' ? 2 : 0, maximumFractionDigits: unit === 'EUR' ? 2 : 1 }).format(value);
  return unit === 'EUR' ? `${text} €` : unit === '%' ? `${text} %` : text;
};

/** Frase con las cifras principales que devuelve cada herramienta (`facts`), tal cual, sin calcular nada. */
function sentence(content: string): string {
  try {
    const data = JSON.parse(content) as { title?: string; facts?: { label: string; value: number | string | null; unit: string }[]; unknowns?: string[]; asOf?: string };
    const parts = (data.facts || []).slice(0, 4).map((fact) => `${fact.label}: ${fact.value == null ? 'sin dato' : typeof fact.value === 'number' ? number(fact.value, fact.unit) : fact.value}`);
    const unknown = data.unknowns?.length ? ` Falta: ${data.unknowns.slice(0, 2).join('; ')}.` : '';
    return `${data.title || 'Resultado'}: ${parts.join(', ') || 'sin datos'}${data.asOf ? ` (datos a ${data.asOf})` : ''}.${unknown}`;
  } catch {
    return 'Resultado no legible.';
  }
}

export class MockProvider implements AiProvider {
  id = 'mock' as const;
  readonly demo = true;
  private enabled: boolean;
  /** Fallos programados para las próximas llamadas (pruebas). */
  script: MockFailure[] = [];
  /** Retardo entre trozos de streaming (ms). */
  delayMs = 0;
  calls: ProviderRequest[] = [];

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  configured() {
    return this.enabled;
  }

  async generate(request: ProviderRequest, onEvent?: (event: StreamEvent) => void): Promise<ProviderResult> {
    this.calls.push(request);
    const failure = this.script.shift();
    const abortable = (ms: number) => new Promise<void>((resolve, reject) => {
      if (request.signal.aborted) { reject(Object.assign(new Error('abort'), { name: 'AbortError' })); return; }
      const timer = setTimeout(resolve, ms);
      request.signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('abort'), { name: 'AbortError' })); }, { once: true });
    });
    if (failure === 'hang') await abortable(10 * 60_000);
    if (failure === 'rate_limited') throw Object.assign(new Error('simulado: 429'), { status: 429 });
    if (failure === 'unavailable') throw Object.assign(new Error('simulado: 503'), { status: 503 });
    if (failure === 'error') throw Object.assign(new Error('simulado: 500'), { status: 500 });
    const input = estimateInput(request.system, request.messages, request.tools);
    const results = toolResults(request.messages);
    const question = lastUserText(request.messages);
    if (request.tools?.length && !results.length && failure !== 'invalid') {
      const names = new Set(request.tools.map((tool) => tool.name));
      const wanted = ROUTES.filter(([pattern, tool]) => pattern.test(question) && names.has(tool)).map(([, tool]) => tool);
      const calls = [...new Set(wanted)].slice(0, 3).map((name, index) => ({ id: `mock_${index + 1}`, name, input: name === 'simulate' ? simulateInput(question) : {} }));
      if (calls.length) {
        for (const call of calls) onEvent?.({ type: 'tool_call', name: call.name });
        return { text: '', toolCalls: calls, usage: { input, output: 20 * calls.length, cacheRead: 0, cacheWrite: 0 }, stopReason: 'tool_use', model: 'balance-demo-1' };
      }
    }
    let text: string;
    if (failure === 'invalid') text = request.schema ? 'esto no es JSON' : '';
    else if (request.schema) text = JSON.stringify(minimal(request.schema));
    else if (results.length) text = `Modo demostración. Con tus datos de Balance:\n${results.map((row) => `• ${sentence(row.content)}`).join('\n')}`;
    else text = 'Modo demostración. No he encontrado datos de Balance que respondan a esta pregunta; prueba a preguntar por tu patrimonio, tus gastos, tus objetivos o tu cartera.';
    if (request.stream && onEvent) {
      for (const chunk of text.match(/[\s\S]{1,24}/g) || []) {
        if (this.delayMs) await abortable(this.delayMs);
        else if (request.signal.aborted) throw Object.assign(new Error('abort'), { name: 'AbortError' });
        onEvent({ type: 'text', text: chunk });
      }
    }
    return { text, toolCalls: [], usage: { input, output: estimateTokens(text), cacheRead: 0, cacheWrite: 0 }, stopReason: 'end', model: 'balance-demo-1' };
  }
}

function simulateInput(question: string): Record<string, unknown> {
  const amount = Number((question.match(/(\d[\d.]*(?:,\d+)?)\s*(?:€|euros)/i)?.[1] || '0').replace(/\./g, '').replace(',', '.'));
  const pct = Number(question.match(/(\d+(?:,\d+)?)\s*%/)?.[1]?.replace(',', '.') || '0');
  if (/cae|ca[ií]da|baja/i.test(question)) return { kind: 'market_drop', percent: Math.min(90, Math.max(1, pct || 20)) };
  if (/amortiz/i.test(question)) return { kind: 'amortize', amount: amount || 1000 };
  if (/retir|saco|sacar/i.test(question)) return { kind: 'withdraw', amount: amount || 1000 };
  return { kind: 'save_more', amount: amount || 300 };
}

/** Valor mínimo que cumple un esquema (para respuestas estructuradas simuladas). */
function minimal(schema: import('../types.js').JsonSchema): unknown {
  switch (schema.type) {
    case 'object': return Object.fromEntries((schema.required || []).map((key) => [key, minimal(schema.properties?.[key] || { type: 'string' })]));
    case 'array': return [];
    case 'string': return schema.enum?.[0] ?? 'demostración';
    case 'number': case 'integer': return schema.minimum ?? 0;
    case 'boolean': return false;
  }
}
