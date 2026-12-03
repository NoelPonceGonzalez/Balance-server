/**
 * MACROFASE 04 (A.4) — Consumo de IA: una fila por llamada a un proveedor. Sin prompts, respuestas ni cifras
 * financieras. Se conserva 400 días (TTL) para costes por periodo.
 */
import mongoose from 'mongoose';

const AiUsageSchema = new mongoose.Schema(
  {
    runId: { type: String, required: true },
    step: { type: Number, default: 1 },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    feature: { type: String, required: true },
    task: { type: String, required: true },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    at: { type: Date, required: true },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    cacheReadTokens: { type: Number, default: 0 },
    cacheWriteTokens: { type: Number, default: 0 },
    estimatedMicro: { type: Number, default: null },
    reportedMicro: { type: Number, default: null },
    measured: { type: Boolean, default: true },
    latencyMs: { type: Number, default: 0 },
    status: { type: String, enum: ['ok', 'error', 'cancelled', 'uncertain'], required: true },
    error: { type: String, default: null },
    demo: { type: Boolean, default: false },
  },
  { versionKey: false },
);
AiUsageSchema.index({ userId: 1, at: -1 });
AiUsageSchema.index({ at: -1 });
AiUsageSchema.index({ at: 1 }, { expireAfterSeconds: 400 * 86_400, name: 'ttl_at' });

export const AiUsage = mongoose.model('PatAiUsage', AiUsageSchema, 'pat_ai_usage');
