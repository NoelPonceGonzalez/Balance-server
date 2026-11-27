import { createHash } from 'node:crypto';

/**
 * Huella corta del usuario al que va un aviso push (privacidad, 2026-11-27). No identifica a nadie fuera de
 * Balance: el móvil guarda la huella de la sesión abierta y, si un aviso llega para otra cuenta (suscripción
 * que quedó asociada al usuario anterior), lo muestra sin datos financieros. El cliente calcula la misma
 * huella en `client/src/lib/push.ts`.
 */
export function pushAudience(userId: string): string {
  return createHash('sha256').update(String(userId)).digest('hex').slice(0, 16);
}
