/**
 * MACROFASE 04 (A.5) — Contadores de presupuesto (micro-USD o ejecuciones) y reservas abiertas. Los contadores
 * caducan solos (TTL) cuando su periodo ya no importa; las reservas que nadie concilia (proceso caído) se liberan
 * con `sweepReservations` al pasar su fecha de caducidad.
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
    status: { type: String, enum: ['held', 'settled', 'released'], default: 'held' },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
ReservationSchema.index({ status: 1, expiresAt: 1 });

export const AiBudgetCounter = mongoose.model('PatAiBudgetCounter', CounterSchema, 'pat_ai_budget_counters');
export const AiReservation = mongoose.model('PatAiReservation', ReservationSchema, 'pat_ai_reservations');
