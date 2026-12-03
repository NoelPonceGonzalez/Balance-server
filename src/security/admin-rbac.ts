/**
 * MACROFASE 06 (L): roles y permisos de la administración interna. Puro.
 *
 * - Nadie es administrador por defecto: el rol solo existe si se concede con la herramienta local
 *   (src/scripts/ai-admin.ts rol …), que deja registro. No hay credenciales conocidas ni cuenta inicial.
 * - El rol se lee de la base en cada petición: el cliente no puede afirmarlo (ni por parámetro ni por token).
 * - Ningún permiso da acceso a datos financieros de nadie: solo estado del sistema, consumo agregado,
 *   planes de inteligencia, indicadores y reservas inciertas.
 */
export const ADMIN_ROLES = ['viewer', 'operator'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_PERMISSIONS = [
  'status.read',
  'usage.read',
  'reservations.read',
  'reservations.reconcile',
  'flags.read',
  'flags.write',
  'entitlements.read',
  'entitlements.write',
  'audit.read',
  // MACROFASE 08: comercial, costes, soporte y analítica agregada (nunca datos financieros de usuarios).
  'commerce.read',
  'commerce.write',
  'costs.read',
  'costs.write',
  'support.read',
  'support.write',
  'analytics.read',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  viewer: ['status.read', 'usage.read', 'reservations.read', 'flags.read', 'entitlements.read', 'audit.read', 'commerce.read', 'costs.read', 'support.read', 'analytics.read'],
  operator: ADMIN_PERMISSIONS,
};

/** Las acciones que cambian algo exigen confirmación explícita en el cuerpo (repetir el identificador). */
export const NEEDS_CONFIRMATION: readonly AdminPermission[] = ['reservations.reconcile', 'flags.write', 'entitlements.write', 'commerce.write', 'costs.write'];

export type GrantRecord = { roles?: string[] | null; revokedAt?: Date | null; expiresAt?: Date | null } | null;

export function activeRoles(grant: GrantRecord, now: Date): AdminRole[] {
  if (!grant || grant.revokedAt) return [];
  if (grant.expiresAt && grant.expiresAt.getTime() <= now.getTime()) return [];
  return (grant.roles || []).filter((role): role is AdminRole => (ADMIN_ROLES as readonly string[]).includes(role));
}

export function can(roles: AdminRole[], permission: AdminPermission): boolean {
  return roles.some((role) => ROLE_PERMISSIONS[role].includes(permission));
}

/** Gate de administración: el código o la huella deben haberse confirmado hace poco (autenticación reforzada). */
export const ADMIN_GATE_MAX_AGE_SECONDS = 15 * 60;

export function freshGate(payload: { purpose?: string; userId?: string; iat?: number } | null, userId: string, nowSeconds: number): boolean {
  if (!payload || payload.purpose !== 'gate' || payload.userId !== userId || typeof payload.iat !== 'number') return false;
  return nowSeconds - payload.iat <= ADMIN_GATE_MAX_AGE_SECONDS && payload.iat <= nowSeconds + 60;
}
