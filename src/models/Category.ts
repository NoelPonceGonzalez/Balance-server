import mongoose from 'mongoose';

/**
 * 5.C — Categoría personal o ajuste de una de serie (subcategoría, tipo, archivada). Los movimientos guardan el nombre
 * como texto: archivar o crear categorías no cambia ni reclasifica ningún movimiento anterior.
 */
const CategorySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    /** Clave de comparación (sin mayúsculas ni acentos): evita duplicados como «Ocio» y «ocio». */
    key: { type: String, required: true },
    parent: { type: String, default: '' },
    kind: { type: String, enum: ['expense', 'income', 'both'], default: 'expense' },
    archived: { type: Boolean, default: false },
    /** 5.D: gasto esencial (vivienda, comida, salud…). Lo usa el fondo de emergencia; lo decide el usuario. */
    essential: { type: Boolean, required: false },
  },
  { timestamps: true },
);

CategorySchema.index({ userId: 1, key: 1 }, { unique: true });

export const Category = mongoose.model('PatCategory', CategorySchema, 'pat_categories');
