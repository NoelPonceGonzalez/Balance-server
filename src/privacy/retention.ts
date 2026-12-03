/**
 * MACROFASE 06 (J.5): retención configurable. Sin variables, no se borra nada (comportamiento actual).
 *   NOTIFICATIONS_RETENTION_DAYS=365   borra avisos enviados más antiguos (mínimo 30 días)
 *   ADMIN_LOG_RETENTION_DAYS=1825      borra registros de administración más antiguos (mínimo 365 días)
 * Lo demás ya caduca solo (TTL: conversaciones, uso de IA, idempotencia, sesiones, informes, sugerencias).
 * Nunca toca datos financieros: movimientos, cuentas, posiciones, planes e históricos se conservan mientras
 * exista la cuenta.
 */
import type { Env } from '../config/env-check.js';
import { intIn } from '../config/env-check.js';

export type RetentionPolicy = { notificationsDays: number | null; adminLogDays: number | null };

export function retentionPolicy(env: Env, problems: string[] = []): RetentionPolicy {
  const days = (name: string, min: number) => (env[name]?.trim() ? intIn(env, name, -1, min, 36500, problems) : -1);
  const notifications = days('NOTIFICATIONS_RETENTION_DAYS', 30);
  const admin = days('ADMIN_LOG_RETENTION_DAYS', 365);
  return { notificationsDays: notifications > 0 ? notifications : null, adminLogDays: admin > 0 ? admin : null };
}

export function cutoff(days: number | null, now: Date): Date | null {
  return days ? new Date(now.getTime() - days * 86_400_000) : null;
}

/** Colecciones que la retención puede tocar. Cualquier otra está prohibida (prueba en retention.test.ts). */
export const RETENTION_TARGETS = ['pat_notifications', 'pat_ai_admin_log'] as const;

export async function applyRetention(policy: RetentionPolicy, now = new Date()): Promise<{ notifications: number; adminLog: number }> {
  const out = { notifications: 0, adminLog: 0 };
  const notes = cutoff(policy.notificationsDays, now);
  if (notes) {
    const { Notification } = await import('../models/Notification.js');
    out.notifications = (await Notification.deleteMany({ createdAt: { $lt: notes } })).deletedCount ?? 0;
  }
  const admin = cutoff(policy.adminLogDays, now);
  if (admin) {
    const { AiAdminLog } = await import('../models/AiAdmin.js');
    out.adminLog = (await AiAdminLog.deleteMany({ at: { $lt: admin } })).deletedCount ?? 0;
  }
  return out;
}
