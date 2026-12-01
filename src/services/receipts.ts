import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { Account } from '../models/Account.js';
import { Receipt } from '../models/Receipt.js';
import { User } from '../models/User.js';
import { HttpError } from '../http.js';
import { todayKey } from '../domain/finance.js';
import { asId, asMoney, asReceipt, asText } from '../validate.js';
import { insertMovement, recordSnapshot } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';

export interface ReceiptDraft {
  accountId: string;
  image: string;
  lines: { name: string; amount: number }[];
  confirmDuplicate: boolean;
}

/**
 * Tique personal (3.F). Acepta el formato de siempre (una línea: `name` + `amount`, p. ej. solo el total) y el
 * nuevo con varias líneas (`lines`). No obliga a desglosar: una línea con el total vale.
 */
export function readReceipt(body: Record<string, unknown>): ReceiptDraft {
  const image = asReceipt(body.receipt, true);
  const accountId = asId(body.accountId, 'El banco') as string;
  const raw = Array.isArray(body.lines) ? body.lines : [{ name: body.name, amount: body.amount }];
  if (raw.length === 0) throw new HttpError(400, 'El tique no tiene ninguna línea.');
  if (raw.length > 60) throw new HttpError(400, 'Demasiadas líneas en un tique.');
  const lines = raw.map((item: unknown, index: number) => {
    const row = (item || {}) as Record<string, unknown>;
    return { name: asText(row.name, raw.length > 1 ? `Línea ${index + 1}: el gasto` : 'El gasto', 80), amount: asMoney(row.amount, raw.length > 1 ? `Línea ${index + 1}: el importe` : 'El importe') };
  });
  return { accountId, image, lines, confirmDuplicate: body.confirmDuplicate === true };
}

/**
 * RF5 + RF6: el tique entero en una transacción: un gasto por línea (mismas reglas que `chargeFull`: cuenta propia,
 * en euros y no archivada, fecha de hoy) y el justificante con sus enlaces. Si una línea falla, no queda ninguna.
 * Con clave, repetir tras perder la respuesta devuelve el mismo tique en vez de restar otra vez.
 */
export async function saveReceiptOnce(userId: string, draft: ReceiptDraft, idem: IdempotencyRequest | null): Promise<Outcome<{ ok: true; receiptId: string; movements: string[] }>> {
  const user = await User.findById(userId).select('timezone');
  const date = todayKey(user?.timezone || 'Europe/Madrid');
  const outcome = await idempotentTransaction(userId, idem, 201, async (session) => {
    const account = await Account.findOne({ _id: draft.accountId, userId }).session(session);
    if (!account) throw new HttpError(404, 'Ese banco no está.');
    if (account.archived) throw new HttpError(400, 'Ese banco está archivado.');
    if (account.currency !== 'EUR') throw new HttpError(400, 'El tique se resta de una cuenta en euros.');
    const imageHash = createHash('sha256').update(draft.image).digest('hex');
    const seen = await Receipt.findOne({ userId, imageHash }).session(session).select('_id').lean();
    if (seen && !draft.confirmDuplicate) throw new HttpError(409, 'Este tique ya está apuntado (misma foto).', 'duplicate_receipt');
    const receiptId = String(new mongoose.Types.ObjectId());
    const linked: { name: string; amount: number; movementId: string }[] = [];
    for (const line of draft.lines) {
      const saved = await insertMovement(
        session,
        userId,
        { type: 'expense', date, amount: line.amount, currency: 'EUR', category: '', description: line.name, accountId: draft.accountId, applyToBalances: true, confirmDuplicate: true },
        { source: 'receipt', receiptId },
      );
      linked.push({ ...line, movementId: saved.id });
    }
    await Receipt.create([{ _id: receiptId, userId, accountId: draft.accountId, image: draft.image, imageHash, date, lines: linked }], { session });
    return { ok: true as const, receiptId, movements: linked.map((line) => line.movementId) };
  });
  await recordSnapshot(userId);
  return outcome;
}

export async function readOwnReceipt(userId: string, id: string) {
  const receipt = await Receipt.findOne({ _id: asId(id, 'El tique'), userId }).lean();
  if (!receipt) throw new HttpError(404, 'Ese tique no está.');
  return receipt;
}
