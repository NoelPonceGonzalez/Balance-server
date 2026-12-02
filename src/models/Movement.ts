import mongoose from 'mongoose';

const MovementSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    type: {
      type: String,
      enum: ['income', 'expense', 'buy', 'sell', 'fee', 'transfer', 'deposit', 'withdrawal', 'reward', 'adjustment'],
      required: true,
    },
    date: { type: String, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true, uppercase: true, trim: true },
    eurPerUnit: { type: Number, default: null },
    category: { type: String, default: '', maxlength: 80 },
    description: { type: String, default: '', maxlength: 500 },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', required: true },
    counterAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', default: null },
    holdingId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatHolding', default: null },
    counterHoldingId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatHolding', default: null },
    quantity: { type: Number, default: null },
    direction: { type: String, enum: ['in', 'out'], required: false },
    fee: { type: Number, default: null },
    applyToBalances: { type: Boolean, default: true },
    fingerprint: { type: String, default: '' },
    source: { type: String, default: 'manual' },
    // Orden límite que generó este movimiento (source 'limit'). Solo en esos movimientos; índice único parcial.
    limitOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatLimitOrder', required: false },
    // Tique personal del que sale este gasto (3.F). Borrar o editar el gasto actualiza el justificante.
    receiptId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatReceipt', required: false },
    effects: { type: mongoose.Schema.Types.Mixed, default: null },
    // 5.E: lote de importación del que sale (source 'import') e identidad de su fila (id del banco o archivo+fila).
    // Índice único parcial: la misma fila no entra dos veces aunque dos importaciones lleguen a la vez.
    importId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatImport', required: false },
    importKey: { type: String, required: false },
    // 5.B.6: retención de un dividendo (informativa, misma moneda). `amount` sigue siendo lo cobrado (neto).
    withholding: { type: Number, required: false },
    // MACROFASE 03 (2.1): significado financiero elegido por el usuario (ver domain/flows.ts). Sin él, se deduce.
    flowKind: { type: String, required: false },
    // 5.H.2: periodo que resume un ingreso o gasto agrupado. Solo informativo: la fecha contable es `date`.
    // Campo aditivo: los movimientos que no lo tienen siguen igual.
    period: {
      type: new mongoose.Schema(
        {
          kind: { type: String, enum: ['week', 'month', 'custom'], required: true },
          from: { type: String, required: true },
          to: { type: String, required: true },
        },
        { _id: false },
      ),
      required: false,
    },
  },
  { timestamps: true },
);

MovementSchema.index({ userId: 1, date: -1 });
// RF1: una orden límite produce como mucho un movimiento, aunque dos ejecuciones lleguen a la vez.
MovementSchema.index(
  { limitOrderId: 1 },
  { unique: true, name: 'limit_order_unique', partialFilterExpression: { limitOrderId: { $type: 'objectId' } } },
);

// 5.E: una fila importada (por id del banco o por archivo + fila) entra como mucho una vez por usuario.
MovementSchema.index(
  { userId: 1, importKey: 1 },
  { unique: true, name: 'import_key_unique', partialFilterExpression: { importKey: { $type: 'string' } } },
);

export const Movement = mongoose.model('PatMovement', MovementSchema, 'pat_movements');
