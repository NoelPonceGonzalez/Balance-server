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

export const LimitOrder = mongoose.model('PatLimitOrder', LimitOrderSchema, 'pat_limit_orders');
