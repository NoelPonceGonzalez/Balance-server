/**
 * MACROFASE 04 (A.5) — Contadores de presupuesto (micro-USD o ejecuciones) y reservas abiertas. Los contadores
 * caducan solos (TTL) cuando su periodo ya no importa; las reservas que nadie concilia (proceso caído) pasan a
 * «inciertas» con `sweepReservations` (no se liberan: el proveedor pudo cobrar) y se concilian a mano.
 */
import mongoose from 'mongoose';

const CounterSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    used: { type: Number, default: 0 },
    unit: { type: String, enum: ['micro', 'runs'], required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);
CounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'ttl_expires' });

const ReservationSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    keys: { type: [{ key: String, amount: Number, unit: String, _id: false }], default: [] },
    micro: { type: Number, required: true },
    status: { type: String, enum: ['held', 'settled', 'released', 'uncertain', 'reconciled'], default: 'held' },
    expiresAt: { type: Date, required: true },
    /** MACROFASE 05 (I.6): por qué quedó incierta y cómo se concilió. */
    reason: { type: String, default: null },
    uncertainAt: { type: Date, default: null },
    reconciledAt: { type: Date, default: null },
    actualMicro: { type: Number, default: null },
    /** MACROFASE 06 (M.2): referencia del panel o factura del proveedor con la que se concilió, y quién lo hizo. */
    evidence: { type: String, default: null, maxlength: 200 },
    reconciledBy: { type: String, default: null, maxlength: 80 },
  },
  { timestamps: true, versionKey: false },
);
ReservationSchema.index({ status: 1, expiresAt: 1 });

export const AiBudgetCounter = mongoose.model('PatAiBudgetCounter', CounterSchema, 'pat_ai_budget_counters');
export const AiReservation = mongoose.model('PatAiReservation', ReservationSchema, 'pat_ai_reservations');
