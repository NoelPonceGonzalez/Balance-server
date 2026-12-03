/**
 * MACROFASE 08 (J) — Registro de eventos de producto. No hace nada con ANALYTICS_MODE=off (por defecto).
 * Nunca lanza: la analítica no puede romper una operación del usuario.
 */
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { ProductEvent } from '../models/Commerce.js';
import { User } from '../models/User.js';
import { readCommerce } from '../commerce/gates.js';
import { cleanProps, isEventName, shouldStore, userKey } from '../commerce/product-events.js';

const mode = () => readCommerce(process.env).analytics;

export const analyticsKey = (userId: string) => userKey(config.jwtSecret, userId);

export async function trackEvent(userId: string, name: string, props: Record<string, unknown> = {}, at = new Date()): Promise<boolean> {
  try {
    const current = mode();
    if (current === 'off' || !isEventName(name) || !mongoose.isValidObjectId(userId)) return false;
    const pref = (await User.findById(userId).select('analytics').lean()) as { analytics?: 'on' | 'off' | null } | null;
    if (!shouldStore(current, pref?.analytics)) return false;
    const day = at.toISOString().slice(0, 10);
    const key = analyticsKey(userId);
    // «active» y los «first_*» se guardan una vez (por día o para siempre): sin contar de más.
    if (name === 'active' && (await ProductEvent.exists({ userKey: key, name, day }))) return false;
    if (name.startsWith('first_') && (await ProductEvent.exists({ userKey: key, name }))) return false;
    await ProductEvent.create({ userKey: key, name, day, props: cleanProps(props), at });
    return true;
  } catch {
    return false;
  }
}
