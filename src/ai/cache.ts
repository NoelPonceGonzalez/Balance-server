/**
 * MACROFASE 05 (I.3) — Caché por usuario de resultados deterministas (datos de automatización, historial de
 * clasificación, informes dinámicos). En memoria del proceso, nunca compartida entre usuarios:
 *   · la clave siempre empieza por el usuario;
 *   · caduca sola (TTL corto) y se invalida en cuanto el usuario escribe algo por la API (cualquier POST, PUT,
 *     PATCH o DELETE con respuesta correcta), así nunca se devuelve como actual algo que ya cambió;
 *   · versión de reglas en la clave: un cambio de cálculo no reutiliza resultados viejos;
 *   · tamaño acotado (se descarta lo más antiguo).
 * No guarda respuestas de modelos ni texto de conversaciones.
 */

interface Entry {
  at: number;
  ttl: number;
  generation: number;
  value: Promise<unknown>;
}

const MAX_ENTRIES = 2000;
const entries = new Map<string, Entry>();
const generations = new Map<string, number>();
export const CACHE_VERSION = 'c1';

export function userGeneration(userId: string): number {
  return generations.get(userId) ?? 0;
}

/** Invalida todo lo de un usuario (tras una escritura suya, al borrar la cuenta…). */
export function invalidateUser(userId: string): void {
  generations.set(userId, userGeneration(userId) + 1);
  for (const key of entries.keys()) if (key.startsWith(`${userId}|`)) entries.delete(key);
}

export async function cached<T>(userId: string, name: string, ttlMs: number, load: () => Promise<T>, now = Date.now()): Promise<T> {
  if (!userId) return load();
  const key = `${userId}|${CACHE_VERSION}|${name}`;
  const generation = userGeneration(userId);
  const hit = entries.get(key);
  if (hit && hit.generation === generation && now - hit.at < hit.ttl) return hit.value as Promise<T>;
  const value = load();
  entries.set(key, { at: now, ttl: ttlMs, generation, value });
  value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
  if (entries.size > MAX_ENTRIES) {
    const oldest = [...entries.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, entries.size - MAX_ENTRIES);
    for (const [k] of oldest) entries.delete(k);
  }
  return value;
}

export function cacheStats() {
  return { entries: entries.size, users: generations.size };
}

/** Peticiones POST que solo leen o calculan (no cambian datos del usuario): no invalidan. */
const READ_ONLY_POSTS = ['/api/ai/auto/classify', '/api/ai/ask', '/api/ai/simulate', '/api/ai/invest/explain', '/api/ai/reports/preview'];

/** Middleware: tras una escritura correcta de un usuario autenticado, su caché deja de valer. */
export function invalidateOnWrite(req: { method: string; originalUrl?: string }, res: { on(event: 'finish', listener: () => void): unknown; statusCode: number }, next: () => void): void {
  const path = (req.originalUrl || '').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !READ_ONLY_POSTS.includes(path)) {
    res.on('finish', () => {
      const userId = (req as { userId?: string }).userId;
      if (userId && res.statusCode < 400) invalidateUser(userId);
    });
  }
  next();
}
