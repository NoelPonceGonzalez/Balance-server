/**
 * MACROFASE 06 (I.3): huella de una colección para comprobar una restauración (en desarrollo o pruebas).
 * Independiente del orden: combina con XOR el SHA-256 de cada documento serializado de forma estable.
 * Si la huella de antes y la de después coinciden, la restauración no ha inventado, perdido ni cambiado documentos.
 */
import crypto from 'crypto';

/** JSON con claves ordenadas (y ObjectId/Date como texto) para que el mismo documento dé siempre la misma huella. */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'object' && value && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
    return JSON.stringify((value as { toHexString: () => string }).toHexString());
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class Fingerprint {
  private acc = Buffer.alloc(32);
  count = 0;

  add(doc: unknown): void {
    const digest = crypto.createHash('sha256').update(stableStringify(doc)).digest();
    for (let i = 0; i < 32; i += 1) this.acc[i] ^= digest[i];
    this.count += 1;
  }

  hex(): string {
    return this.acc.toString('hex');
  }
}

export function compareFingerprints(before: Record<string, { count: number; hash: string }>, after: Record<string, { count: number; hash: string }>) {
  const diffs: { collection: string; before: number | null; after: number | null; sameContent: boolean }[] = [];
  for (const collection of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[collection];
    const b = after[collection];
    if (!a || !b || a.count !== b.count || a.hash !== b.hash) diffs.push({ collection, before: a?.count ?? null, after: b?.count ?? null, sameContent: Boolean(a && b && a.hash === b.hash) });
  }
  return diffs;
}
