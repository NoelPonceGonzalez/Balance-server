import mongoose from 'mongoose';

const AccountSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    platform: { type: String, required: true, trim: true, maxlength: 80 },
    kind: { type: String, enum: ['bank', 'cash', 'broker', 'exchange', 'wallet', 'other'], required: true },
    tracking: { type: String, enum: ['balance', 'positions'], required: true },
    currency: { type: String, required: true, uppercase: true, trim: true, maxlength: 8 },
    balance: { type: Number, required: true, default: 0 },
    eurPerUnit: { type: Number, default: null },
    notes: { type: String, default: '', maxlength: 2000 },
    publicAddress: { type: String, default: '', maxlength: 200 },
    archived: { type: Boolean, default: false },
    /** Apartados que la persona ha activado aunque aún estén vacíos. */
    sections: { type: [String], default: [] },
    // B030 (2): correcciones de saldo en monedas no fiat. No entran en el libro (la renta las leería como cripto);
    // aquí queda la traza: cuándo, de cuánto a cuánto, moneda y cambio de referencia.
    balanceCorrections: {
      type: [{ at: { type: Date, required: true }, from: Number, to: Number, currency: String, eurPerUnit: Number, _id: false }],
      default: [],
    },
    balanceUpdatedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true },
);

export const Account = mongoose.model('PatAccount', AccountSchema, 'pat_accounts');
