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
    // `reverted`: ejecución deshecha a petición del usuario. Es final: la orden no vuelve a vigilarse.
    status: { type: String, enum: ['open', 'filling', 'filled', 'cancelled', 'reverted'], default: 'open', index: true },
    movementId: { type: String, default: '' },
    filledAt: { type: Date, default: null },
    fillPriceEur: { type: Number, default: null },
    quantity: { type: Number, default: null },
    cancelledAt: { type: Date, default: null },
    revertedAt: { type: Date, default: null },
    // Traza de la compra que se deshizo (el movimiento sale del libro; aquí queda qué era).
    reversal: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);

// B019 + D084: «esa orden ya está en espera» = mismo usuario, cuenta de origen, activo, importe, límite y moneda,
// abierta. Atómica con este índice. Órdenes idénticas en cuentas (exchanges) distintas conviven. Al ejecutarse o
// cancelarse la orden sale del índice y se puede volver a crear otra igual.
// Sustituye a `open_order_unique` (sin la cuenta), que se retira al arrancar el uso de órdenes (limit-orders.ts).
LimitOrderSchema.index(
  { userId: 1, accountId: 1, asset: 1, spendEur: 1, limitPrice: 1, limitCurrency: 1 },
  { unique: true, name: 'open_order_account_unique', partialFilterExpression: { status: 'open' } },
);

export const LimitOrder = mongoose.model('PatLimitOrder', LimitOrderSchema, 'pat_limit_orders');
