import mongoose from 'mongoose';

const LimitOrderSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    asset: { type: String, enum: ['bitcoin', 'ethereum'], required: true },
    spendEur: { type: Number, required: true },
    limitPrice: { type: Number, required: true },
    limitCurrency: { type: String, enum: ['USD', 'EUR'], required: true },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', required: true },
    holdingId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatHolding', required: true },
    status: { type: String, enum: ['open', 'filling', 'filled', 'cancelled'], default: 'open', index: true },
    movementId: { type: String, default: '' },
    filledAt: { type: Date, default: null },
    fillPriceEur: { type: Number, default: null },
    quantity: { type: Number, default: null },
    cancelledAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// B019: la regla de siempre («esa orden ya está en espera»: mismo usuario, activo, importe, límite y moneda, abierta),
// ahora atómica. Al ejecutarse o cancelarse la orden sale del índice y se puede volver a crear otra igual.
LimitOrderSchema.index(
  { userId: 1, asset: 1, spendEur: 1, limitPrice: 1, limitCurrency: 1 },
  { unique: true, name: 'open_order_unique', partialFilterExpression: { status: 'open' } },
);

export const LimitOrder = mongoose.model('PatLimitOrder', LimitOrderSchema, 'pat_limit_orders');
