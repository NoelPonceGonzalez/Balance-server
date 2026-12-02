/**
 * Validación de un subconjunto de JSON Schema (el que usan nuestras herramientas y respuestas estructuradas).
 * Sin dependencias. Devuelve la lista de problemas; vacía si el valor es válido.
 */
import type { JsonSchema } from './types.js';

export function schemaProblems(value: unknown, schema: JsonSchema, path = '$'): string[] {
  const problems: string[] = [];
  const at = (msg: string) => problems.push(`${path}: ${msg}`);
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) { at('debe ser un objeto'); break; }
      const obj = value as Record<string, unknown>;
      for (const key of schema.required || []) if (obj[key] === undefined) at(`falta «${key}»`);
      for (const [key, item] of Object.entries(obj)) {
        const sub = schema.properties?.[key];
        if (!sub) { if (schema.additionalProperties === false) at(`propiedad no permitida «${key}»`); continue; }
        if (item === undefined) continue;
        problems.push(...schemaProblems(item, sub, `${path}.${key}`));
      }
      break;
    }
    case 'array': {
      if (!Array.isArray(value)) { at('debe ser una lista'); break; }
      if (schema.maxItems != null && value.length > schema.maxItems) at(`más de ${schema.maxItems} elementos`);
      if (schema.items) value.forEach((item, index) => problems.push(...schemaProblems(item, schema.items as JsonSchema, `${path}[${index}]`)));
      break;
    }
    case 'string':
      if (typeof value !== 'string') { at('debe ser texto'); break; }
      if (schema.maxLength != null && value.length > schema.maxLength) at(`más de ${schema.maxLength} caracteres`);
      if (schema.enum && !schema.enum.includes(value)) at('valor no permitido');
      break;
    case 'number':
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value)) { at('debe ser un número'); break; }
      if (schema.type === 'integer' && !Number.isInteger(value)) at('debe ser entero');
      if (schema.minimum != null && value < schema.minimum) at(`menor que ${schema.minimum}`);
      if (schema.maximum != null && value > schema.maximum) at(`mayor que ${schema.maximum}`);
      if (schema.enum && !schema.enum.includes(value)) at('valor no permitido');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') at('debe ser verdadero o falso');
      break;
  }
  return problems;
}

/** Extrae el primer objeto JSON de un texto (los modelos a veces lo envuelven en ```json). */
export function parseJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { return undefined; }
    }
    return undefined;
  }
}
