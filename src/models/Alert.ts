import mongoose from 'mongoose';

const AlertSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    quoteKey: { type: String, required: true },
    thresholdPct: { type: Number, default: 3 },
    bandArmed: { type: Boolean, default: true },
    above: { type: Number, default: null },
    aboveArmed: { type: Boolean, default: true },
    below: { type: Number, default: null },
    belowArmed: { type: Boolean, default: true },
    watching: { type: Boolean, default: false },
    // Cuándo configuró el usuario a mano el aviso de porcentaje (D050). Null en los avisos creados solos
    // (`rememberAlert`) y en los antiguos, cuyo origen no se puede asegurar con los datos.
    pctSetByUser: { type: Date, default: null },
    enabled: { type: Boolean, default: true },
  },
  { timestamps: true },
);

AlertSchema.index({ userId: 1, quoteKey: 1 }, { unique: true });

// MACROFASE 06 (F): el bucle de mercado busca avisos por cotización para todos los usuarios a la vez.
AlertSchema.index({ quoteKey: 1 });

export const Alert = mongoose.model('PatAlert', AlertSchema, 'pat_alerts');
