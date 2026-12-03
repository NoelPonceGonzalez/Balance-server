/**
 * MACROFASE 06 (B/C/E/G/H/L): opciones de seguridad e infraestructura y su validación. Puro: no lee .env
 * ni conecta con nada (env.ts lo llama con process.env). Todo lo nuevo viene apagado o con el valor de
 * siempre, así que desplegar este código no cambia el comportamiento hasta que se active algo a propósito.
 *
 *   AUTH_SESSIONS=on            sesiones por dispositivo con token corto + renovación rotatoria (por defecto off)
 *   AUTH_LEGACY_TOKENS=off      deja de aceptar los tokens de 365 días sin sesión (solo tras migrar; por defecto on)
 *   AUTH_REFRESH_COOKIE=on      renovación en cookie HttpOnly (exige HTTPS de extremo a extremo; por defecto off)
 *   AUTH_ACCESS_TTL_MIN=15      vida del token de acceso con sesiones (5–60)
 *   AUTH_IDLE_DAYS=30           caducidad por inactividad (1–90)
 *   AUTH_MAX_DAYS=180           caducidad absoluta (7–365)
 *   CORS_VERCEL_PREVIEWS=off    deja de aceptar https://balance-client-*.vercel.app (por defecto on, como hoy)
 *   HOST=127.0.0.1              interfaz de escucha (por defecto 0.0.0.0, como hoy)
 *   TRUST_PROXY_HOPS=2          saltos de proxy de confianza (por defecto 1, como hoy)
 *   HSTS=on                     Strict-Transport-Security en respuestas servidas por HTTPS (por defecto off)
 *   RATE_LIMIT_STORE=mongo      límites compartidos entre instancias (por defecto memory)
 *   ACCESS_LOG=off|on           registro estructurado de peticiones (por defecto on solo en producción)
 *   JOBS_COORDINATION=on        procesos periódicos con lease en MongoDB para varias instancias (por defecto off)
 *   ADMIN_API=on                administración interna por HTTP (por defecto off; ver security/admin-api.ts)
 *   APP_ENV=staging             entorno lógico (development, test, staging, production)
 */
export type Env = Record<string, string | undefined>;

export type SecurityConfig = {
  appEnv: 'development' | 'test' | 'staging' | 'production';
  authSessions: boolean;
  legacyTokens: boolean;
  refreshCookie: boolean;
  accessTtlMinutes: number;
  idleDays: number;
  maxDays: number;
  corsVercelPreviews: boolean;
  host: string;
  trustProxyHops: number;
  hsts: boolean;
  rateLimitStore: 'memory' | 'mongo';
  accessLog: boolean;
  jobsCoordination: boolean;
  adminApi: boolean;
};

const ON = new Set(['on', 'true', '1', 'yes', 'si', 'sí']);
const OFF = new Set(['off', 'false', '0', 'no']);

export function flag(env: Env, name: string, fallback: boolean, problems?: string[]): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (ON.has(raw)) return true;
  if (OFF.has(raw)) return false;
  problems?.push(`${name} tiene un valor no reconocido; se usa ${fallback ? 'on' : 'off'}.`);
  return fallback;
}

export function intIn(env: Env, name: string, fallback: number, min: number, max: number, problems?: string[]): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems?.push(`${name} debe ser un entero entre ${min} y ${max}; se usa ${fallback}.`);
    return fallback;
  }
  return value;
}

export function appEnvOf(env: Env): SecurityConfig['appEnv'] {
  const raw = (env.APP_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
  if (raw === 'production' && env.NODE_ENV === 'production') return 'production';
  if (raw === 'staging') return 'staging';
  if (raw === 'test') return 'test';
  return 'development';
}

export function readSecurity(env: Env, problems: string[] = []): SecurityConfig {
  const appEnv = appEnvOf(env);
  const production = env.NODE_ENV === 'production';
  const store = (env.RATE_LIMIT_STORE || 'memory').trim().toLowerCase();
  if (store !== 'memory' && store !== 'mongo') problems.push('RATE_LIMIT_STORE solo admite memory o mongo; se usa memory.');
  const host = (env.HOST || '0.0.0.0').trim();
  if (!/^(0\.0\.0\.0|127\.0\.0\.1|::|::1|localhost|[a-z0-9.-]+)$/i.test(host)) problems.push('HOST no parece una interfaz válida.');
  return {
    appEnv,
    authSessions: flag(env, 'AUTH_SESSIONS', false, problems),
    legacyTokens: flag(env, 'AUTH_LEGACY_TOKENS', true, problems),
    refreshCookie: flag(env, 'AUTH_REFRESH_COOKIE', false, problems),
    accessTtlMinutes: intIn(env, 'AUTH_ACCESS_TTL_MIN', 15, 5, 60, problems),
    idleDays: intIn(env, 'AUTH_IDLE_DAYS', 30, 1, 90, problems),
    maxDays: intIn(env, 'AUTH_MAX_DAYS', 180, 7, 365, problems),
    corsVercelPreviews: flag(env, 'CORS_VERCEL_PREVIEWS', true, problems),
    host,
    trustProxyHops: intIn(env, 'TRUST_PROXY_HOPS', 1, 0, 5, problems),
    hsts: flag(env, 'HSTS', false, problems),
    rateLimitStore: store === 'mongo' ? 'mongo' : 'memory',
    accessLog: flag(env, 'ACCESS_LOG', production, problems),
    jobsCoordination: flag(env, 'JOBS_COORDINATION', false, problems),
    adminApi: flag(env, 'ADMIN_API', false, problems),
  };
}

export type EnvReport = { errors: string[]; warnings: string[]; security: SecurityConfig };

/**
 * Comprueba combinaciones peligrosas. `errors` son configuraciones que no deben arrancar así, y solo pueden
 * aparecer al activar algo nuevo de M06 (con la configuración actual de producción no hay ninguno);
 * `warnings`, cosas que conviene corregir. No incluye nunca el valor de un secreto.
 */
export function validateEnv(env: Env): EnvReport {
  const warnings: string[] = [];
  const errors: string[] = [];
  const security = readSecurity(env, warnings);
  const production = env.NODE_ENV === 'production';
  const secret = env.JWT_SECRET?.trim() || '';
  if (production && !secret) errors.push('Falta JWT_SECRET.');
  if (secret && secret.length < 32) warnings.push('JWT_SECRET tiene menos de 32 caracteres: conviene una cadena aleatoria larga.');
  // Solo avisos: un error aquí podría impedir arrancar una producción que hoy funciona.
  if (secret && /cambia-esto|dev-only|changeme/i.test(secret)) warnings.push('JWT_SECRET parece un valor de ejemplo.');
  if (!env.MONGODB_URI?.trim()) warnings.push('Falta MONGODB_URI: se usará la base local de desarrollo.');
  if (production && env.MONGODB_URI && !/^mongodb\+srv:\/\//.test(env.MONGODB_URI) && !/[?&](tls|ssl)=true/.test(env.MONGODB_URI)) {
    warnings.push('MONGODB_URI de producción sin TLS explícito (mongodb+srv o tls=true).');
  }
  const origins = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (production && origins.some((o) => o.startsWith('http://'))) warnings.push('CORS_ORIGINS incluye orígenes http:// en producción.');
  if (security.refreshCookie && !security.authSessions) errors.push('AUTH_REFRESH_COOKIE=on necesita AUTH_SESSIONS=on.');
  if (security.refreshCookie && security.corsVercelPreviews) {
    errors.push('Con la renovación en cookie, CORS_VERCEL_PREVIEWS debe estar en off (solo orígenes exactos).');
  }
  if (!security.legacyTokens && !security.authSessions) errors.push('AUTH_LEGACY_TOKENS=off sin AUTH_SESSIONS=on dejaría a todos sin sesión.');
  if (security.adminApi && production && !security.hsts) errors.push('ADMIN_API=on en producción exige HTTPS (HSTS=on).');
  if (security.adminApi && !security.authSessions) errors.push('ADMIN_API=on exige AUTH_SESSIONS=on (sesiones revocables).');
  if (security.appEnv === 'staging' && production) errors.push('APP_ENV=staging no puede ir con NODE_ENV=production.');
  if (security.host === '0.0.0.0' && security.hsts) warnings.push('Con HTTPS delante, HOST=127.0.0.1 evita exponer Node directamente.');
  return { errors, warnings, security };
}

const PREVIEW = /^balance-client(?:-[a-z0-9-]+)?\.vercel\.app$/;

/** Decide CORS. Sin `origin` (misma web, curl, app) se permite: CORS no es autenticación. */
export function originAllowed(origin: string | undefined, exact: string[], previews: boolean): boolean {
  if (!origin) return true;
  if (exact.includes(origin)) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:') return false;
    if (url.hostname === 'balance-client.vercel.app') return true;
    return previews && PREVIEW.test(url.hostname);
  } catch {
    return false;
  }
}
