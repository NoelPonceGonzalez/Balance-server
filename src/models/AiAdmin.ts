/**
 * MACROFASE 05 (J) — Administración de la inteligencia sin endpoints públicos: indicadores en caliente (un documento
 * «global») y registro de cada acción administrativa. Solo los escribe la herramienta local src/scripts/ai-admin.ts.
 */
import mongoose from 'mongoose';

const AiFlagsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    /** Apaga toda la inteligencia con modelo (las funciones deterministas siguen). */
    off: { type: Boolean, default: false },
    providers: { type: [String], default: [] },
    features: { type: [String], default: [] },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);

const AiAdminLogSchema = new mongoose.Schema(
  {
    at: { type: Date, default: () => new Date() },
    actor: { type: String, required: true, maxlength: 80 },
    action: { type: String, required: true, maxlength: 60 },
    /** Usuario afectado (si lo hay). Nunca datos financieros ni conversaciones. */
    target: { type: String, default: null },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    host: { type: String, default: null },
  },
  { versionKey: false },
);
AiAdminLogSchema.index({ at: -1 });

export const AiFlags = mongoose.model('PatAiFlags', AiFlagsSchema, 'pat_ai_flags');
export const AiAdminLog = mongoose.model('PatAiAdminLog', AiAdminLogSchema, 'pat_ai_admin_log');
