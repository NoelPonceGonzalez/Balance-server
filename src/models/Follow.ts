import mongoose from 'mongoose';

/**
 * Seguimiento voluntario de un activo (estrella). Independiente de las posiciones y de los avisos de precio:
 * comprar o vender no lo cambia, y quitarlo no borra ningún aviso personalizado.
 */
const FollowSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    quoteKey: { type: String, required: true },
  },
  { timestamps: true },
);

FollowSchema.index({ userId: 1, quoteKey: 1 }, { unique: true });
FollowSchema.index({ quoteKey: 1 });

export const Follow = mongoose.model('PatFollow', FollowSchema, 'pat_follows');
