import mongoose from 'mongoose';
import type { RateStore, RateVerdict } from '../http.js';

/**
 * MACROFASE 06 (E): límites compartidos entre instancias, en MongoDB (sin Redis ni servicios nuevos).
 *
 * Ventana fija: un documento por clave y ventana, con `$inc` atómico y caducidad TTL. Es algo más permisiva
 * que la ventana deslizante en los bordes (hasta 2×max en el cambio de ventana); a cambio, una sola
 * operación por petición. Desactivado por defecto: se activa con RATE_LIMIT_STORE=mongo.
 * La clave guardada es un resumen SHA-256: en la base no quedan IPs, correos ni identificadores en claro.
 */
const RateHitSchema = new mongoose.Schema(
  {
    _id: { type: String },
    n: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);
RateHitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RateHit = mongoose.model('PatRateHit', RateHitSchema, 'pat_rate_hits');

export function windowKey(digest: string, windowMs: number, now: number): { id: string; start: number } {
  const start = Math.floor(now / windowMs) * windowMs;
  return { id: `${digest}:${start}`, start };
}

export class MongoRateStore implements RateStore {
  private digest: (key: string) => string;

  constructor(digest: (key: string) => string) {
    this.digest = digest;
  }

  async hit(key: string, max: number, windowMs: number, now: number): Promise<RateVerdict> {
    const { id, start } = windowKey(this.digest(key), windowMs, now);
    const row = await RateHit.findOneAndUpdate(
      { _id: id },
      { $inc: { n: 1 }, $setOnInsert: { expiresAt: new Date(start + windowMs + 60_000) } },
      { upsert: true, new: true, lean: true },
    );
    const n = Number(row?.n ?? 1);
    return n <= max ? { allowed: true, retryAfterMs: 0 } : { allowed: false, retryAfterMs: Math.max(1000, start + windowMs - now) };
  }
}
