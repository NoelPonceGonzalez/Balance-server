import mongoose from 'mongoose';

/**
 * 5.C — Presupuesto mensual de una categoría (referencia de planificación, no mueve dinero). Vigente de `from` a `to`
 * (meses YYYY-MM; `to` vacío = sin fin). Cambiar el importe desde un mes cierra el anterior y abre otro: los meses
 * pasados conservan el importe que tenían.
 */
const BudgetSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    category: { type: String, required: true, trim: true, maxlength: 80 },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'EUR' },
    from: { type: String, required: true },
    to: { type: String, default: '' },
    archived: { type: Boolean, default: false },
  },
  { timestamps: true },
);

BudgetSchema.index({ userId: 1, archived: 1 });

export const Budget = mongoose.model('PatBudget', BudgetSchema, 'pat_budgets');
