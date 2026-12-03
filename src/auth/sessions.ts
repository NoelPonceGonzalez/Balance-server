import crypto from 'crypto';

/**
 * MACROFASE 06 (B): sesiones por dispositivo con renovación rotatoria. Lógica pura (sin base de datos).
 *
 * - El token de renovación es `<idSesión>.<secreto>`; en la base solo se guarda el SHA-256 del secreto.
 * - Cada renovación cambia el secreto (rotación). Los últimos resúmenes se guardan para detectar reutilización.
 * - Presentar un secreto ya rotado:
 *   · dentro de un margen corto (dos pestañas renovando a la vez) → `race`: no se revoca, el cliente relee;
 *   · fuera de ese margen → `reuse`: alguien tiene una copia; se revoca la sesión entera.
 * - Caducidad doble: por inactividad y absoluta. Ninguna depende de huellas del dispositivo.
 */
export const REFRESH_SECRET_BYTES = 32;
export const KEEP_PREVIOUS = 5;

export type SessionPolicy = {
  accessTtlMinutes: number;
  idleDays: number;
  maxDays: number;
  raceGraceMs: number;
};

export const DEFAULT_SESSION_POLICY: SessionPolicy = { accessTtlMinutes: 15, idleDays: 30, maxDays: 180, raceGraceMs: 30_000 };

export type StoredSession = {
  id: string;
  userId: string;
  currentHash: string;
  previous: { hash: string; at: Date }[];
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  revokedAt?: Date | null;
};

export type RefreshDecision =
  | { kind: 'rotate' }
  | { kind: 'race' }
  | { kind: 'reuse' }
  | { kind: 'expired' }
  | { kind: 'revoked' }
  | { kind: 'invalid' };

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

export function newSecret(): string {
  return crypto.randomBytes(REFRESH_SECRET_BYTES).toString('base64url');
}

export function composeToken(sessionId: string, secret: string): string {
  return `${sessionId}.${secret}`;
}

/** Separa `<id>.<secreto>`. Devuelve null ante cualquier forma inesperada (sin lanzar). */
export function parseToken(raw: unknown): { sessionId: string; secret: string } | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const match = /^([a-f0-9]{24})\.([A-Za-z0-9_-]{32,64})$/.exec(raw.trim());
  return match ? { sessionId: match[1], secret: match[2] } : null;
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function idleLimit(session: Pick<StoredSession, 'lastUsedAt'>, policy: SessionPolicy): number {
  return session.lastUsedAt.getTime() + policy.idleDays * 86_400_000;
}

export function decideRefresh(session: StoredSession | null, secret: string, now: number, policy: SessionPolicy = DEFAULT_SESSION_POLICY): RefreshDecision {
  if (!session) return { kind: 'invalid' };
  if (session.revokedAt) return { kind: 'revoked' };
  const presented = hashSecret(secret);
  const previous = session.previous.find((row) => sameHash(row.hash, presented));
  if (!sameHash(session.currentHash, presented)) {
    if (!previous) return { kind: 'invalid' };
    return now - previous.at.getTime() <= policy.raceGraceMs ? { kind: 'race' } : { kind: 'reuse' };
  }
  if (now >= session.expiresAt.getTime() || now >= idleLimit(session, policy)) return { kind: 'expired' };
  return { kind: 'rotate' };
}

/** Lista de resúmenes anteriores tras rotar: el actual pasa a anterior, se guardan los últimos KEEP_PREVIOUS. */
export function rotatedPrevious(session: Pick<StoredSession, 'currentHash' | 'previous'>, now: Date): { hash: string; at: Date }[] {
  return [{ hash: session.currentHash, at: now }, ...session.previous].slice(0, KEEP_PREVIOUS);
}

/**
 * Etiqueta legible del dispositivo, deliberadamente gruesa («iPhone · Safari»): sin versiones, sin modelo
 * exacto, sin IP. Sirve para reconocer la sesión en la lista, no para identificar a nadie.
 */
export function deviceLabel(userAgent: unknown): string {
  const ua = typeof userAgent === 'string' ? userAgent.slice(0, 400) : '';
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Dispositivo';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /CriOS|Chrome\//.test(ua)
      ? 'Chrome'
      : /FxiOS|Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Navegador';
  return `${device} · ${browser}`;
}

export const REFRESH_COOKIE = '__Host-balance_rt';

/** Lee una cookie concreta de la cabecera `Cookie` (sin dependencias). */
export function readCookie(header: unknown, name: string): string {
  if (typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

/** Cookie de renovación: solo HTTPS, inaccesible desde JavaScript, nunca enviada desde otro sitio. */
export function refreshCookie(token: string, maxAgeSeconds: number): string {
  return `${REFRESH_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
}

export function clearRefreshCookie(): string {
  return `${REFRESH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
