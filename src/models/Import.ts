import mongoose from 'mongoose';

/**
 * 5.E (B.8–B.10) — Lote de importación (CSV, Excel, PDF). Solo metadatos: nunca el contenido del archivo
 * (privacidad: el archivo se lee en el dispositivo; aquí llega el hash y las filas que el usuario confirmó).
 * `failed` registra intentos que no guardaron nada (sin movimientos), para que el historial no esconda nada.
 */
const ImportSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatAccount', required: true },
    fileName: { type: String, default: '', maxlength: 120 },
    fileKind: { type: String, enum: ['csv', 'xlsx', 'pdf', 'other'], default: 'other' },
    fileHash: { type: String, required: true, maxlength: 128 },
    /** Parte n de m cuando el usuario aceptó partir un archivo grande en varios lotes (cada uno atómico). */
    part: { type: Number, default: 1 },
    parts: { type: Number, default: 1 },
    rowCount: { type: Number, required: true },
    imported: { type: Number, default: 0 },
    status: { type: String, enum: ['applied', 'undone', 'failed'], required: true },
    failure: { type: String, default: '' },
    moves: {
      type: [new mongoose.Schema({ movementId: { type: String, required: true }, row: { type: Number, required: true }, fingerprint: { type: String, required: true } }, { _id: false })],
      default: [],
    },
    undoneAt: { type: Date, default: null },
  },
  { timestamps: true },
);

ImportSchema.index({ userId: 1, createdAt: -1 });

export const Import = mongoose.model('PatImport', ImportSchema, 'pat_imports');
