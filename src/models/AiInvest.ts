/**
 * MACROFASE 04 (E) — Perfil de inversor declarado por el usuario y fotos mínimas de las observaciones.
 * El perfil solo guarda lo que el usuario escribe (nada inferido de su comportamiento); lo observado en sus datos se
 * calcula al vuelo y se enseña aparte, marcado como observado.
 */
import mongoose from 'mongoose';

const InvestorProfileSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, unique: true },
    horizonYears: { type: Number, default: null, min: 0, max: 60 },
    risk: { type: String, enum: ['low', 'medium', 'high'], default: null },
    experience: { type: String, enum: ['none', 'basic', 'advanced'], default: null },
    objectives: { type: [String], default: [] },
    liquidityNeeds: { type: String, enum: ['low', 'medium', 'high'], default: null },
    exclusions: { type: [String], default: [] },
  },
  { timestamps: true, versionKey: false },
);

const InsightRecordSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    kind: { type: String, required: true },
    day: { type: String, required: true },
    metrics: { type: mongoose.Schema.Types.Mixed, default: {} },
    rulesVersion: { type: String, required: true },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 400 * 86_400_000) },
  },
  { versionKey: false },
);

InsightRecordSchema.index({ userId: 1, kind: 1, day: 1 }, { unique: true });
InsightRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const InvestorProfile = mongoose.model('PatInvestorProfile', InvestorProfileSchema, 'pat_ai_investor_profiles');
export const InsightRecord = mongoose.model('PatInsightRecord', InsightRecordSchema, 'pat_ai_insights');
