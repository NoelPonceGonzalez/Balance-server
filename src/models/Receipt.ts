import mongoose from 'mongoose';

/**
 * RF6 (3.F): justificante de un tique personal. Va en MongoDB, en la misma transacción que sus gastos:
 * no hay ficheros sueltos que puedan quedar huérfanos. Solo lo ve su dueño.
 */
const ReceiptSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', required: true },
    image: { type: String, required: true, maxlength: 500_000 },
    // Huella de la foto: la misma foto otra vez es el mismo tique (se avisa en vez de restar dos veces).
    imageHash: { type: String, required: true },
    date: { type: String, required: true },
    lines: {
      type: [{ name: { type: String, required: true }, amount: { type: Number, required: true }, movementId: { type: String, required: true }, _id: false }],
      default: [],
    },
  },
  { timestamps: true },
);

ReceiptSchema.index({ userId: 1, imageHash: 1 });

export const Receipt = mongoose.model('PatReceipt', ReceiptSchema, 'pat_receipts');
