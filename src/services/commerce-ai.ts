/**
 * MACROFASE 08 (C/H): plan de inteligencia que corresponde al acceso comercial. Lo usa ai/runtime.ts solo cuando
 * no hay un ajuste manual de administración (AiEntitlement). Sin suscripción ni concesión devuelve null y el
 * gateway sigue como hasta ahora (plan básico). Al terminar el acceso, vuelve a básico: la IA de pago deja de
 * consumirse en ese momento, porque cada petición vuelve a resolver el plan.
 */
import mongoose from 'mongoose';
import type { EntitlementRecord } from '../ai/entitlements.js';
import { aiPlanFor } from '../commerce/access.js';
import { accessOf } from './commerce.js';

export async function commercialAiRecord(userId: string, now = new Date()): Promise<EntitlementRecord | null> {
  if (!mongoose.isValidObjectId(userId)) return null;
  const access = await accessOf(userId, now);
  if (access.tier !== 'intelligence') return null;
  const ai = aiPlanFor(access);
  if (ai.plan === 'basic') return null;
  return {
    plan: ai.plan,
    until: ai.until ? new Date(ai.until) : null,
    limits: ai.limits ?? undefined,
    status: 'active',
  };
}
