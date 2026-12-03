/**
 * MACROFASE 05 (I.4) — Resultado de una herramienta, compacto para el modelo: sin campos vacíos (null, '', [] y {}) y
 * sin repetir lo que ya se sabe (moneda, siempre EUR). No cambia ninguna cifra ni el orden: el grounding se comprueba
 * contra el resultado completo, que sigue guardándose aparte.
 */
const DROP_KEYS = new Set(['currency']);

function prune(value: unknown): unknown {
  if (value == null) return undefined;
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (Array.isArray(value)) {
    const items = value.map(prune).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DROP_KEYS.has(key)) continue;
      const next = prune(item);
      if (next !== undefined) out[key] = next;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value;
}

/** Fact con valor null («no se sabe») se conserva como null: decir que falta un dato es información. */
export function compactToolResult(result: unknown): string {
  if (!result || typeof result !== 'object') return JSON.stringify(result ?? null);
  const raw = result as Record<string, unknown>;
  const facts = Array.isArray(raw.facts) ? (raw.facts as Record<string, unknown>[]).map((fact) => ({ label: fact.label, value: fact.value ?? null, unit: fact.unit })) : undefined;
  const rest = prune({ ...raw, facts: undefined }) as Record<string, unknown> | undefined;
  return JSON.stringify({ ...(rest || {}), ...(facts ? { facts } : {}) });
}
