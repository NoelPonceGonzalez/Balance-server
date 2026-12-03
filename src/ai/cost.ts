/**
 * MACROFASE 04 (A.4/A.5) — Coste de una ejecución. Todo en micro-dólares enteros (1 USD = 1.000.000) para que los
 * contadores de presupuesto no acumulen errores de coma flotante. Las estimaciones se distinguen siempre de lo que
 * informa el proveedor.
 */
import type { PriceEntry } from './catalog.js';
import type { AiMessage, AiToolSpec, TokenUsage } from './types.js';

export const MICRO = 1_000_000;

/** Coste en micro-USD de unos tokens a un precio por millón. Redondeo hacia arriba: nunca se infravalora. */
export function costMicro(usage: TokenUsage, price: PriceEntry): number {
  const perToken = (perMillion: number | null, tokens: number) => (perMillion == null ? 0 : perMillion * tokens);
  // precio por millón × tokens = micro-USD exactos (1e6 × 1e-6).
  const total = perToken(price.input, usage.input)
    + perToken(price.output, usage.output)
    + perToken(price.cacheRead ?? price.input, usage.cacheRead)
    + perToken(price.cacheWrite ?? price.input, usage.cacheWrite);
  return Math.ceil(total);
}

/** Estimación de tokens de un texto (≈ 3,5 caracteres por token en español; redondeo hacia arriba). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function estimateInput(system: string, messages: AiMessage[], tools: AiToolSpec[] = []): number {
  let chars = system.length;
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'text') chars += part.text.length;
      else if (part.type === 'tool_call') chars += part.name.length + JSON.stringify(part.input).length;
      else chars += part.content.length + part.name.length;
    }
    chars += 8;
  }
  for (const tool of tools) chars += tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length;
  // Margen del 15 % y sobrecoste fijo de herramientas (los proveedores añaden instrucciones propias).
  return Math.ceil((chars / 3.5) * 1.15) + (tools.length ? 400 : 0);
}

/**
 * Reserva del peor caso: toda la entrada estimada más el máximo de salida permitido. Si el modelo cobra más por
 * escribir en caché que por la entrada normal (Anthropic: 1,25×), la entrada se cuenta a ese precio (MACROFASE 05).
 */
export function worstCaseMicro(inputTokens: number, maxOutputTokens: number, price: PriceEntry): number {
  const writeIsDearer = price.cacheWrite != null && price.cacheWrite > price.input;
  return writeIsDearer
    ? costMicro({ input: 0, output: maxOutputTokens, cacheRead: 0, cacheWrite: inputTokens }, price)
    : costMicro({ input: inputTokens, output: maxOutputTokens, cacheRead: 0, cacheWrite: 0 }, price);
}

export const usd = (micro: number) => Math.round(micro) / MICRO;
