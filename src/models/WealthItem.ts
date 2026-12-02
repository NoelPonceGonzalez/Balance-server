import mongoose from 'mongoose';

/**
 * 5.A — Bien o deuda que no es una cuenta ni una posición (vivienda, vehículo, metales, hipoteca, préstamo…).
 * Las valoraciones no se sobrescriben: corregir añade otra y marca la anterior como sustituida; retirar la marca como
 * retirada. Nada de esto crea movimientos ni toca saldos (D106). Colección nueva; no cambia ningún dato anterior.
 */
const ValuationSchema = new mongoose.Schema(
  {
    value: { type: Number, required: true },
    /** Fecha efectiva (YYYY-MM-DD). */
    date: { type: String, required: true },
    note: { type: String, default: '', maxlength: 200 },
    createdAt: { type: Date, default: () => new Date() },
    supersededBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    voided: { type: Boolean, default: false },
    voidedAt: { type: Date, default: null },
  },
  { _id: true },
);

const WealthItemSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    side: { type: String, enum: ['asset', 'liability'], required: true },
    kind: { type: String, required: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    currency: { type: String, required: true, uppercase: true, trim: true, maxlength: 8, default: 'EUR' },
    eurPerUnit: { type: Number, default: null },
    liquidity: { type: String, enum: ['available', 'reserved', 'marketable', 'illiquid', null], default: null },
    counts: { type: Boolean, default: true },
    linkedAssetId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatWealthItem', default: null },
    acquisitionValue: { type: Number, default: null },
    acquiredOn: { type: String, default: '' },
    notes: { type: String, default: '', maxlength: 500 },
    archived: { type: Boolean, default: false },
    valuations: { type: [ValuationSchema], default: [] },
    /** Traza de cambios en los datos del bien (no en su valor, que va en `valuations`). */
    changes: {
      type: [{ at: { type: Date, required: true }, field: String, from: mongoose.Schema.Types.Mixed, to: mongoose.Schema.Types.Mixed, _id: false }],
      default: [],
    },
  },
  { timestamps: true },
);

WealthItemSchema.index({ userId: 1, archived: 1 });

export const WealthItem = mongoose.model('PatWealthItem', WealthItemSchema, 'pat_wealth_items');
