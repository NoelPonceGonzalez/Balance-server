import mongoose from 'mongoose';

/**
 * Resultado de una operación financiera por clave de idempotencia (B018).
 * Se escribe en la misma transacción que la operación: o existen los dos, o ninguno.
 * Índice único por usuario y clave: dos peticiones simultáneas con la misma clave no pueden ejecutarse las dos.
 */
const IdempotencyRecordSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    key: { type: String, required: true, maxlength: 128 },
    scope: { type: String, required: true, maxlength: 120 },
    requestHash: { type: String, required: true },
    // 0 mientras la transacción no ha terminado (nunca visible fuera de ella); después, el estado HTTP devuelto.
    status: { type: Number, default: 0 },
    body: { type: mongoose.Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

IdempotencyRecordSchema.index({ userId: 1, key: 1 }, { unique: true, name: 'user_key_unique' });
IdempotencyRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'expires_ttl' });

export const IdempotencyRecord = mongoose.model('PatIdempotencyRecord', IdempotencyRecordSchema, 'pat_idempotency');
