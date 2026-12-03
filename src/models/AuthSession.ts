import mongoose from 'mongoose';

/**
 * MACROFASE 06 (B): una sesión por dispositivo. Solo se crea con AUTH_SESSIONS=on.
 * Sin IP, sin huella del dispositivo: la etiqueta es gruesa («iPhone · Safari»).
 */
const AuthSessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    currentHash: { type: String, required: true },
    previous: { type: [{ hash: { type: String, required: true }, at: { type: Date, required: true }, _id: false }], default: [] },
    label: { type: String, default: 'Dispositivo', maxlength: 60 },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    reason: { type: String, enum: ['logout', 'logout-all', 'revoked', 'reuse', 'password', 'expired', 'account', null], default: null },
    /** Se borra sola un tiempo después de caducar o revocarse (TTL). */
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true },
);

AuthSessionSchema.index({ userId: 1, revokedAt: 1, lastUsedAt: -1 });
AuthSessionSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const AuthSession = mongoose.model('PatAuthSession', AuthSessionSchema, 'pat_auth_sessions');
