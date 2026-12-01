import mongoose from 'mongoose';

const PLACES = ['objeto', 'cs2', 'tf2', 'steam', 'ledger', 'trezor', 'tangem', 'safepal', 'onekey', 'otro'] as const;

const ExtraSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    place: { type: String, enum: PLACES, required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    valueEur: { type: Number, required: true },
    costEur: { type: Number, default: null },
    notes: { type: String, default: '', maxlength: 500 },
    // B012 (3.J): la ruta ya validaba y enviaba estos campos, pero el esquema no los tenía y Mongoose los descartaba
    // al guardar (la foto, la fecha de compra y las dos opciones se perdían). No cambian el cálculo del patrimonio.
    imageUrl: { type: String, default: '', maxlength: 500 },
    boughtOn: { type: String, default: '' },
    track: { type: Boolean, default: false },
    counts: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const EXTRA_PLACES = PLACES;
export const Extra = mongoose.model('PatExtra', ExtraSchema, 'pat_extras');
