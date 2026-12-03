/**
 * MACROFASE 04 (A.6/B.5/C.5/D.6/E.6) — Plan de inteligencia de cada usuario y sus preferencias y consentimientos.
 * Sin registro: plan básico, sin consentimientos y con los avisos inteligentes apagados.
 */
import mongoose from 'mongoose';

const AiEntitlementSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, unique: true },
    plan: { type: String, enum: ['basic', 'intelligence-trial', 'intelligence', 'experimental'], default: 'basic' },
    grant: { type: [String], default: [] },
    revoke: { type: [String], default: [] },
    limits: { type: mongoose.Schema.Types.Mixed, default: null },
    until: { type: Date, default: null },
    note: { type: String, default: '', maxlength: 200 },
    /** MACROFASE 05 (J): estado, acceso experimental, modelos permitidos y funciones apagadas para este usuario. */
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    experimental: { type: Boolean, default: false },
    allowedModels: { type: [String], default: [] },
    disabledFeatures: { type: [String], default: [] },
  },
  { timestamps: true, versionKey: false },
);

const AiSettingsSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, unique: true },
    /** Consentimiento para enviar datos financieros propios (resumidos y redactados) a un proveedor de IA. */
    consent: {
      granted: { type: Boolean, default: false },
      at: { type: Date, default: null },
      version: { type: String, default: null },
      /** MACROFASE 05 (I.5): proveedores externos que se le mostraron al dar el permiso (solo a esos van sus datos). */
      providers: { type: [String], default: undefined },
    },
    /** Incluir la posición propia en planes compartidos (nunca datos de otros participantes). */
    includeShared: { type: Boolean, default: true },
    /** Días que se guardan las conversaciones (0 = no se guardan). */
    retentionDays: { type: Number, default: 30, min: 0, max: 365 },
    /** Avisos inteligentes: apagados hasta que el usuario los active. */
    smart: {
      enabled: { type: Boolean, default: false },
      categories: { type: [String], default: ['goals', 'budgets', 'liquidity', 'concentration', 'upcoming', 'income', 'savings', 'anomalies', 'recurring', 'summaries'] },
      maxPerDay: { type: Number, default: 2, min: 0, max: 10 },
      quietFrom: { type: String, default: '22:00' },
      quietTo: { type: String, default: '08:00' },
      digest: { type: Boolean, default: false },
      cooldownHours: { type: Number, default: 72, min: 1, max: 720 },
      enrich: { type: Boolean, default: false },
    },
    /** MACROFASE 05: automatización financiera (detectar y sugerir; nunca escribir dinero). Apagada por defecto. */
    automation: {
      enabled: { type: Boolean, default: false },
      kinds: { type: [String], default: ['recurring', 'anomalies', 'savings'] },
      frequency: { type: String, enum: ['daily', 'weekly'], default: 'weekly' },
      excludeCategories: { type: [String], default: [] },
      excludeMerchants: { type: [String], default: [] },
    },
    /** MACROFASE 05: resúmenes periódicos. Apagados hasta que el usuario elija una frecuencia. */
    summaries: {
      frequency: { type: String, enum: ['off', 'weekly', 'monthly', 'annual'], default: 'off' },
      enrich: { type: Boolean, default: false },
      notify: { type: Boolean, default: true },
    },
    /** Descubrimiento de activos que no tienes: consentimiento propio y separado. */
    discovery: {
      granted: { type: Boolean, default: false },
      at: { type: Date, default: null },
    },
  },
  { timestamps: true, versionKey: false },
);

export const AiEntitlement = mongoose.model('PatAiEntitlement', AiEntitlementSchema, 'pat_ai_entitlements');
export const AiSettings = mongoose.model('PatAiSettings', AiSettingsSchema, 'pat_ai_settings');
