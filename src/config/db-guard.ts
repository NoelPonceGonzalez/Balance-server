/**
 * Guarda de base de datos (fail-closed).
 *
 * Fuera de producción —desarrollo, pruebas, scripts o un NODE_ENV vacío o desconocido— la API
 * solo puede usar las bases autorizadas de desarrollo y pruebas. Cualquier otra, y en especial
 * la de producción (`patrimonio`), detiene el arranque antes de conectar. No hay variable para
 * saltarse esta comprobación: para usar producción hay que arrancar con NODE_ENV=production.
 */
export const PRODUCTION_DATABASE = 'patrimonio';
export const NON_PRODUCTION_DATABASES = ['patrimonio_dev', 'patrimonio_test'] as const;
/**
 * MACROFASE 06 (C.3): base de preproducción. Solo con NODE_ENV=staging exacto, nunca en desarrollo ni pruebas,
 * y nunca la de producción. Sigue siendo fail-closed: cualquier otro nombre detiene el arranque.
 */
export const STAGING_DATABASE = 'patrimonio_staging';

/** Nombre de la base que lleva una cadena de conexión de MongoDB ('' si no lleva). */
export function databaseNameOf(uri: string): string {
  const withoutScheme = uri.trim().replace(/^mongodb(?:\+srv)?:\/\//i, '');
  const afterCredentials = withoutScheme.slice(withoutScheme.lastIndexOf('@') + 1);
  const slash = afterCredentials.indexOf('/');
  if (slash < 0) return '';
  const raw = afterCredentials.slice(slash + 1).split('?')[0];
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isProductionEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv === 'production';
}

/**
 * Devuelve el nombre de la base si está permitida para este entorno; si no, lanza un error
 * que no incluye la cadena de conexión (puede llevar credenciales).
 */
export function assertDatabaseAllowed(nodeEnv: string | undefined, databaseName: string): string {
  if (databaseName === 'powerlifting') {
    throw new Error('Esta aplicación no puede usar la base de datos de Powerlifting.');
  }
  if (isProductionEnv(nodeEnv)) return databaseName;
  if (nodeEnv === 'staging' && databaseName === STAGING_DATABASE) return databaseName;
  if (!(NON_PRODUCTION_DATABASES as readonly string[]).includes(databaseName)) {
    throw new Error(
      `Fuera de producción (NODE_ENV=${nodeEnv || 'sin definir'}) solo se puede usar ${NON_PRODUCTION_DATABASES.join(' o ')}. ` +
        `MONGODB_URI apunta a "${databaseName || '(sin base)'}". Revisa server/.env.`,
    );
  }
  return databaseName;
}
