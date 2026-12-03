import mongoose from 'mongoose';

/**
 * MACROFASE 06 (L): rol de administración interna de una cuenta. Solo lo crea o revoca la herramienta local
 * (src/scripts/ai-admin.ts rol …), con registro. No hay valores por defecto que concedan nada.
 */
const AdminGrantSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true },
    roles: { type: [{ type: String, enum: ['viewer', 'operator'] }], default: [] },
    grantedBy: { type: String, required: true, maxlength: 80 },
    expiresAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
AdminGrantSchema.index({ userId: 1 }, { unique: true });

export const AdminGrant = mongoose.model('PatAdminGrant', AdminGrantSchema, 'pat_admin_grants');
