import mongoose from 'mongoose';

/**
 * SIN USO desde la MACROFASE 03 (2.2): el estado de los fijos vive en `Plan.fixedState`, que leen la previsión, los
 * recordatorios y Finanzas. Se conserva el modelo solo para borrar lo que hubiera al eliminar una cuenta de usuario.
 *
 * 5.C — Datos de Personal Finance sobre un fijo que ya existe en un plan (no es otro motor de recurrencias): categoría,
 * si es una suscripción, cuenta prevista, ocurrencias omitidas y desde cuándo está cancelado en Balance. Va aparte para
 * que editar el plan no lo borre. No cambia los avisos ni la previsión del plan.
 */
const FixedMetaSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatPlan', required: true },
    kind: { type: String, enum: ['recurring', 'interval'], required: true },
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    category: { type: String, default: '', maxlength: 80 },
    subscription: { type: Boolean, default: false },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', default: null },
    skippedDates: { type: [String], default: [] },
    cancelledFrom: { type: String, default: '' },
  },
  { timestamps: true },
);

FixedMetaSchema.index({ userId: 1, planId: 1, kind: 1, itemId: 1 }, { unique: true });

export const FixedMeta = mongoose.model('PatFixedMeta', FixedMetaSchema, 'pat_fixed_meta');
