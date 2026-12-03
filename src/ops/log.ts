/**
 * MACROFASE 06 (H.1): registro estructurado y respetuoso con la privacidad.
 *
 * Una línea JSON por evento. Nunca se registran cuerpos de peticiones ni respuestas; los campos con nombre
 * sensible se sustituyen por «[oculto]» y los textos largos se recortan. El usuario aparece con un seudónimo
 * estable (HMAC truncado), útil para correlacionar sin poder volver al identificador sin la clave del servidor.
 */
import crypto from 'crypto';

const SENSITIVE = /pass|token|secret|authori[sz]ation|cookie|api[-_]?key|^key$|p256dh|^auth$|email|iban|card|cvv|prompt|image|photo|body|gate|pin|lock|amount|balance|saldo|importe/i;

export type LogEntry = Record<string, unknown> & { svc: string; op: string };

let sink: (line: string) => void = (line) => console.log(line);
let pseudoKey = 'balance-dev';

export function configureLog(options: { sink?: (line: string) => void; pseudonymKey?: string }): void {
  if (options.sink) sink = options.sink;
  if (options.pseudonymKey) pseudoKey = options.pseudonymKey;
}

export function pseudonym(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return crypto.createHmac('sha256', `pseudo:${pseudoKey}`).update(String(userId)).digest('hex').slice(0, 12);
}

export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 3) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE.test(key) ? '[oculto]' : redact(inner, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function logEvent(entry: LogEntry, now = new Date()): string {
  const { svc, op, ...rest } = entry;
  const line = JSON.stringify({ t: now.toISOString(), svc, op, ...(redact(rest) as Record<string, unknown>) });
  sink(line);
  return line;
}

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Acepta el identificador que trae la petición si tiene forma segura; si no, genera uno. */
export function requestIdOf(incoming: unknown): string {
  return typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
}

/** Operación sin identificadores: patrón de la ruta («GET /api/plans/:id»), nunca la URL con datos. */
export function operationOf(method: string, baseUrl: string, routePath: unknown): string {
  if (typeof routePath !== 'string') return `${method} (sin ruta)`;
  return `${method} ${baseUrl}${routePath === '/' ? '' : routePath}` || `${method} /`;
}
