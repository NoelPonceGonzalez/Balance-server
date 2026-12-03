/**
 * MACROFASE 05 — Automatización financiera: estado por usuario, sugerencias, reglas de clasificación e informes
 * conservados. Nada de esto es dinero: ninguna colección de aquí cambia saldos, movimientos ni previsiones.
 */
import mongoose from 'mongoose';

/** Estado de la automatización de un usuario: última evaluación, siguiente, marca de agua y bloqueo recuperable. */
const AutomationStateSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, unique: true },
    /** Hasta cuándo está ocupada la pasada (si se interrumpe, caduca sola y otra pasada la retoma). */
    leaseUntil: { type: Date, default: null },
    lastRunAt: { type: Date, default: null },
    nextRunAt: { type: Date, default: null },
    /** Huella de los movimientos en la última pasada (número y última modificación): sin cambios, sin recálculo. */
    fingerprint: { type: String, default: '' },
    lastResult: {
      suggested: { type: Number, default: 0 },
      expired: { type: Number, default: 0 },
      ms: { type: Number, default: 0 },
      error: { type: String, default: null },
    },
    runs: { type: Number, default: 0 },
  },
  { versionKey: false },
);
AutomationStateSchema.index({ nextRunAt: 1 });

/**
 * Sugerencia: detección presentada al usuario. Etapas: suggested → (simulated) → confirmed | dismissed, o expired
 * cuando el hecho deja de darse. Confirmar solo registra la decisión: cualquier cambio de dinero o de previsión lo
 * hace el usuario con las pantallas y rutas de siempre.
 */
const SuggestionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    key: { type: String, required: true, maxlength: 300 },
    kind: { type: String, enum: ['recurring', 'recurring-change', 'anomaly', 'saving'], required: true },
    stage: { type: String, enum: ['suggested', 'simulated', 'confirmed', 'dismissed', 'expired'], default: 'suggested' },
    origin: { type: String, enum: ['rules', 'ai'], default: 'rules' },
    priority: { type: Number, default: 3 },
    title: { type: String, default: '', maxlength: 200 },
    body: { type: String, default: '', maxlength: 600 },
    evidence: { type: mongoose.Schema.Types.Mixed, default: {} },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    feedback: { type: String, enum: ['useful', 'not_useful'], default: null },
    decision: { type: String, default: null, maxlength: 40 },
    rulesVersion: { type: String, default: '' },
    detectedAt: { type: Date, default: () => new Date() },
    evaluatedAt: { type: Date, default: () => new Date() },
    decidedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);
SuggestionSchema.index({ userId: 1, key: 1 }, { unique: true });
SuggestionSchema.index({ userId: 1, stage: 1, priority: 1 });
SuggestionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** Regla de categoría del usuario. Solo afecta a sugerencias futuras; nunca reclasifica nada guardado. */
const ClassificationRuleSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    merchantKey: { type: String, required: true, maxlength: 80 },
    label: { type: String, default: '', maxlength: 80 },
    direction: { type: String, enum: ['out', 'in', 'any'], default: 'out' },
    category: { type: String, required: true, maxlength: 80 },
    amountMin: { type: Number, default: null },
    amountMax: { type: Number, default: null },
    active: { type: Boolean, default: true },
    origin: { type: String, enum: ['correction', 'manual'], default: 'manual' },
    hits: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false },
);
ClassificationRuleSchema.index({ userId: 1, merchantKey: 1, direction: 1, amountMin: 1, amountMax: 1 }, { unique: true });

/**
 * Informe conservado: lo que contenía al generarse (cifras agregadas, no movimientos). Regenerar crea otro
 * documento que apunta al anterior; el anterior no se toca.
 */
const ReportSnapshotSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    kind: { type: String, enum: ['weekly', 'monthly', 'annual', 'investments', 'custom'], required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    generatedAt: { type: Date, default: () => new Date() },
    version: { type: String, required: true },
    origin: { type: String, enum: ['manual', 'scheduled'], default: 'manual' },
    supersedes: { type: mongoose.Schema.Types.ObjectId, default: null },
    content: { type: mongoose.Schema.Types.Mixed, required: true },
    summary: { type: mongoose.Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 2 * 365 * 86_400_000) },
  },
  { versionKey: false },
);
ReportSnapshotSchema.index({ userId: 1, kind: 1, from: 1, generatedAt: -1 });
ReportSnapshotSchema.index({ userId: 1, kind: 1, from: 1, origin: 1 }, { unique: true, partialFilterExpression: { origin: 'scheduled' } });
ReportSnapshotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AutomationState = mongoose.model('PatAutomationState', AutomationStateSchema, 'pat_ai_automation_state');
export const AiSuggestion = mongoose.model('PatAiSuggestion', SuggestionSchema, 'pat_ai_suggestions');
export const ClassificationRule = mongoose.model('PatClassificationRule', ClassificationRuleSchema, 'pat_ai_classification_rules');
export const ReportSnapshot = mongoose.model('PatReportSnapshot', ReportSnapshotSchema, 'pat_ai_reports');
