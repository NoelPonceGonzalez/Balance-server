import { createHash } from 'node:crypto';

/**
 * Idempotencia de las operaciones financieras (B018). Partes puras: forma de la clave y huella de la petición.
 *
 * La clave la genera el cliente una vez por intención de operación (un guardado) y la repite en cada reintento.
 * El servidor guarda, en la misma transacción que la operación, la clave, la huella de lo pedido y la respuesta.
 * Un reintento con la misma clave y la misma huella recibe la respuesta guardada sin volver a ejecutar nada.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';

/** Cuánto se guarda el resultado de una clave. Los reintentos del cliente ocurren en segundos o minutos. */
export const IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$/;

export type KeyCheck = { ok: true; key: string | null } | { ok: false; error: string };

/** Sin cabecera: petición antigua, se atiende como siempre. Con cabecera mal formada: se rechaza. */
export function readIdempotencyKey(raw: unknown): KeyCheck {
  if (raw == null || raw === '') return { ok: true, key: null };
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : null) : raw;
  if (typeof value !== 'string') return { ok: false, error: 'La clave de la operación no es válida.' };
  const key = value.trim();
  if (!KEY_PATTERN.test(key)) return { ok: false, error: 'La clave de la operación no es válida.' };
  return { ok: true, key };
}

/** JSON estable: claves ordenadas y sin `undefined`, para que la misma petición dé siempre la misma huella. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Date) return value.toISOString();
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) continue;
    out[key] = normalize(item);
  }
  return out;
}

/** Huella de lo pedido: operación (método y recurso) + datos ya validados. */
export function requestFingerprint(scope: string, payload: unknown): string {
  return createHash('sha256').update(scope).update('\n').update(canonicalJson(payload)).digest('hex');
}

/** Qué hacer con un registro previo de la misma clave. */
export function priorDecision(
  prior: { requestHash: string; status: number } | null,
  requestHash: string,
): 'run' | 'replay' | 'mismatch' | 'pending' {
  if (!prior) return 'run';
  if (prior.requestHash !== requestHash) return 'mismatch';
  if (!(prior.status > 0)) return 'pending';
  return 'replay';
}

/** E11000 de MongoDB, también cuando llega envuelto por el controlador o por Mongoose. */
export function isDuplicateKeyError(error: unknown): boolean {
  const e = error as { code?: number; codeName?: string; cause?: unknown; errorResponse?: { code?: number } } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.code === 11000 || e.code === 11001 || e.codeName === 'DuplicateKey') return true;
  if (e.errorResponse?.code === 11000) return true;
  return e.cause ? isDuplicateKeyError(e.cause) : false;
}
