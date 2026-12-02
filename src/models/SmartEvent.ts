/**
 * MACROFASE 04 (D) — Registro de avisos inteligentes: qué hecho se avisó (o se tomó como línea base) y cuándo.
 * La clave (usuario, dedupeKey) es única: el mismo hecho no se avisa dos veces aunque dos pasadas coincidan.
 * Caduca a los 400 días (las claves llevan mes o año, así que no se reavisa lo viejo).
 */
import mongoose from 'mongoose';

const SmartEventSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    dedupeKey: { type: String, required: true, maxlength: 400 },
    category: { type: String, required: true },
    status: { type: String, enum: ['sent', 'baseline'], required: true },
    title: { type: String, default: '', maxlength: 160 },
    body: { type: String, default: '', maxlength: 400 },
    enriched: { type: Boolean, default: false },
    at: { type: Date, default: () => new Date() },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 400 * 86_400_000) },
  },
  { versionKey: false },
);

SmartEventSchema.index({ userId: 1, dedupeKey: 1 }, { unique: true });
SmartEventSchema.index({ userId: 1, at: -1 });
SmartEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SmartEvent = mongoose.model('PatSmartEvent', SmartEventSchema, 'pat_ai_smart_events');
