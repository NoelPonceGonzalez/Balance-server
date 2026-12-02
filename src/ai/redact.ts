/**
 * MACROFASE 04 (A.7/B.5) — Redacción antes de que nada salga hacia un proveedor externo, y tratamiento de los textos
 * que no son de fiar (descripciones de movimientos, nombres de activos, OCR, CSV…).
 */

const RULES: { name: string; pattern: RegExp; replace: string }[] = [
  { name: 'clave', pattern: /\b(?:sk|pk|rk|key|token|secret)[-_][A-Za-z0-9_-]{12,}\b/gi, replace: '[clave]' },
  { name: 'bearer', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, replace: 'Bearer [clave]' },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: '[token]' },
  { name: 'iban', pattern: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g, replace: '[IBAN]' },
  { name: 'tarjeta', pattern: /\b(?:\d[ -]?){13,19}\b/g, replace: '[número]' },
  { name: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: '[email]' },
  { name: 'telefono', pattern: /(?:\+\d{2,3}[ ]?)?\b[6789]\d{2}[ ]?\d{3}[ ]?\d{3}\b/g, replace: '[teléfono]' },
  { name: 'dni', pattern: /\b\d{8}[A-HJ-NP-TV-Z]\b/g, replace: '[documento]' },
  { name: 'nie', pattern: /\b[XYZ]\d{7}[A-HJ-NP-TV-Z]\b/g, replace: '[documento]' },
];

export function redact(text: string): { text: string; hits: string[] } {
  let out = text;
  const hits: string[] = [];
  for (const rule of RULES) {
    const next = out.replace(rule.pattern, rule.replace);
    if (next !== out) hits.push(rule.name);
    out = next;
  }
  return { text: out, hits };
}

/** Redacta recursivamente los textos de un objeto (resultados de herramientas). Los números no se tocan. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value).text as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactDeep(item);
    return out as T;
  }
  return value;
}

/**
 * Texto que viene de datos (no del usuario ni de Balance): sin caracteres de control, sin marcas que imiten
 * delimitadores o roles, y recortado. No se interpreta nunca como instrucción: además va dentro de un JSON de datos.
 */
export function untrusted(text: unknown, max = 120): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069]', 'g'), ' ')
    .replace(/<\/?[a-z_][\w:-]*[^>]*>/gi, ' ')
    .replace(/```+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
