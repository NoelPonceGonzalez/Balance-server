import mongoose from 'mongoose';

const NotificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    quoteKey: { type: String, default: null },
    title: { type: String, required: true },
    body: { type: String, required: true },
    direction: { type: String, enum: ['up', 'down', 'due'], required: true },
    changePct: { type: Number, default: null },
    priceEur: { type: Number, default: null },
    floatValue: { type: Number, default: null },
    paintSeed: { type: Number, default: null },
    referenceEur: { type: Number, default: null },
    image: { type: String, default: null },
    url: { type: String, default: null },
    read: { type: Boolean, default: false },
  },
  { timestamps: true },
);

NotificationSchema.index({ userId: 1, createdAt: -1 });
// MACROFASE 06 (F): las ofertas de anuncios se buscan por prefijo `listing:` para todos los usuarios en cada vuelta
// del bucle de mercado; sin este índice, cada vuelta recorre todas las notificaciones. No cambia qué se avisa ni cuándo.
NotificationSchema.index({ quoteKey: 1 });

export const Notification = mongoose.model('PatNotification', NotificationSchema, 'pat_notifications');
