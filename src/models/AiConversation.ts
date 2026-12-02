/**
 * MACROFASE 04 (C) — Conversaciones del asistente. Siempre de un usuario; caducan solas (retención elegida por el
 * usuario, 30 días por defecto; 0 = no se guardan). Se guarda el texto visible y de dónde salió (herramienta, fecha,
 * calidad), nunca los resultados completos de las herramientas ni las instrucciones de sistema.
 */
import mongoose from 'mongoose';

const SourceSchema = new mongoose.Schema(
  {
    tool: { type: String, required: true, maxlength: 40 },
    title: { type: String, default: '', maxlength: 120 },
    asOf: { type: String, default: '' },
    quality: { type: String, default: 'unknown' },
    basis: { type: String, default: 'confirmed' },
    unknowns: { type: [String], default: [] },
    simulation: { type: Boolean, default: false },
  },
  { _id: false },
);

const MessageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'assistant'], required: true },
    text: { type: String, required: true, maxlength: 8000 },
    at: { type: Date, default: () => new Date() },
    kind: { type: String, enum: ['question', 'answer', 'action', 'advice', 'error'], default: 'question' },
    sources: { type: [SourceSchema], default: [] },
    ungrounded: { type: [String], default: [] },
    demo: { type: Boolean, default: false },
  },
  { _id: false },
);

const AiConversationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'PatUser', required: true, index: true },
    title: { type: String, default: '', maxlength: 80 },
    messages: { type: [MessageSchema], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);

AiConversationSchema.index({ userId: 1, updatedAt: -1 });
AiConversationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** Mensajes que se conservan por conversación (los más recientes). */
export const CONVERSATION_MAX_MESSAGES = 60;

export const AiConversation = mongoose.model('PatAiConversation', AiConversationSchema, 'pat_ai_conversations');
