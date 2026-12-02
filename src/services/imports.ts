import mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Import } from '../models/Import.js';
import { Movement } from '../models/Movement.js';
import { Plan } from '../models/Plan.js';
import { Receipt } from '../models/Receipt.js';
import { HttpError } from '../http.js';
import { batchProblems, classifyRows, fingerprintOf, importKeyOf, undoProblems, type ExistingMove, type ImportCandidate, type RowVerdict } from '../domain/imports.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';
import { insertMovement, recordSnapshot, removeMovementInSession } from './ledger.js';
import { requireIndexes } from './required-indexes.js';

/**
 * 5.E (B.8–B.11) — Importación por lotes. El archivo se lee en el dispositivo; aquí llegan filas ya revisadas
 * (tipo elegido por el usuario, nunca por el signo). Reglas:
 *  - Vista previa de solo lectura con la clase de duplicado de cada fila.
 *  - Lote atómico (≤ IMPORT_BATCH_MAX): o entran todas las filas o ninguna; nunca una importación parcial escondida.
 *  - La misma fila (id del banco o archivo + fila) no entra dos veces: índice único y comprobación previa.
 *  - Un duplicado exacto o un solape con un gasto agrupado exige confirmar esa fila.
 *  - Un intento que falla queda en el historial como `failed`, sin movimientos.
 *  - Deshacer es entero y en una transacción, o se rechaza diciendo por qué.
 * Nunca se guarda ni se registra el contenido del archivo.
 */
export interface ImportRequest {
  accountId: string;
  fileName: string;
  fileKind: 'csv' | 'xlsx' | 'pdf' | 'other';
  fileHash: string;
  part: number;
  parts: number;
  rows: ImportCandidate[];
  /** Filas que el usuario confirmó pese a ser duplicado exacto o solapar con un agrupado. */
  confirmed: number[];
}

export interface ImportResult { id: string; imported: number; movementIds: string[] }

async function ownAccount(userId: string, accountId: string, session?: mongoose.ClientSession) {
  const account = await Account.findOne({ _id: accountId, userId }).session(session || null).lean();
  if (!account) throw new HttpError(404, 'La cuenta no existe.');
  if ((account as { archived?: boolean }).archived) throw new HttpError(400, 'La cuenta está archivada.');
  return account as unknown as { currency: string };
}

async function existingFor(userId: string, accountId: string, fileHash: string, rows: ImportCandidate[], session?: mongoose.ClientSession): Promise<ExistingMove[]> {
  if (!rows.length) return [];
  const dates = rows.map((row) => row.date).sort();
  const from = new Date(Date.parse(`${dates[0]}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  const to = new Date(Date.parse(`${dates[dates.length - 1]}T00:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  const docs = await Movement.find({
    userId,
    accountId,
    $or: [
      { date: { $gte: from, $lte: to } },
      { 'period.from': { $lte: to }, 'period.to': { $gte: from } },
      { importKey: { $in: rows.map((row) => importKeyOf(accountId, fileHash, row.row, row.externalId)) } },
    ],
  })
    .select('_id type date amount currency description fingerprint importKey period')
    .session(session || null)
    .lean();
  return docs.map((doc) => ({
    id: String(doc._id),
    type: String(doc.type),
    date: String(doc.date),
    amount: Number(doc.amount),
    currency: String(doc.currency),
    description: String(doc.description || ''),
    fingerprint: String(doc.fingerprint || ''),
    importKey: (doc as { importKey?: string }).importKey || null,
    period: (doc as { period?: { from: string; to: string } }).period?.from ? (doc as { period: { from: string; to: string } }).period : null,
  }));
}

export async function previewImport(userId: string, accountId: string, fileHash: string, rows: ImportCandidate[]): Promise<{ verdicts: RowVerdict[]; problems: string[] }> {
  await ownAccount(userId, accountId);
  const existing = await existingFor(userId, accountId, fileHash, rows);
  return { verdicts: classifyRows(accountId, fileHash, rows, existing), problems: batchProblems(rows, accountId, fileHash) };
}

export async function importOnce(userId: string, request: ImportRequest, idem: IdempotencyRequest | null): Promise<Outcome<ImportResult>> {
  await requireIndexes(Movement, ['import_key_unique']);
  const problems = batchProblems(request.rows, request.accountId, request.fileHash);
  if (problems.length) throw new HttpError(400, problems[0], request.rows.length > 500 ? 'batch_too_large' : 'invalid_batch');
  try {
    const outcome = await idempotentTransaction(userId, idem, 201, async (session) => {
      const account = await ownAccount(userId, request.accountId, session);
      for (const row of request.rows) {
        if (row.currency.toUpperCase() !== account.currency.toUpperCase()) throw new HttpError(400, `La fila ${row.row} está en ${row.currency} y la cuenta en ${account.currency}.`, 'currency_mismatch');
      }
      const verdicts = classifyRows(request.accountId, request.fileHash, request.rows, await existingFor(userId, request.accountId, request.fileHash, request.rows, session));
      const confirmed = new Set(request.confirmed);
      const blocked = verdicts.find((verdict) => verdict.blocked);
      if (blocked) throw new HttpError(409, `La fila ${blocked.row} ya se importó antes.`, 'already_imported');
      const unconfirmed = verdicts.find((verdict) => verdict.needsConfirm && !confirmed.has(verdict.row));
      if (unconfirmed) throw new HttpError(409, `La fila ${unconfirmed.row} parece un movimiento que ya está apuntado: confírmala o quítala.`, 'duplicate');
      const [batch] = await Import.create(
        [{ userId, accountId: request.accountId, fileName: request.fileName, fileKind: request.fileKind, fileHash: request.fileHash, part: request.part, parts: request.parts, rowCount: request.rows.length, status: 'applied' }],
        { session },
      );
      const importId = String(batch._id);
      const moves: { movementId: string; row: number; fingerprint: string }[] = [];
      for (const row of request.rows) {
        const importKey = importKeyOf(request.accountId, request.fileHash, row.row, row.externalId);
        const saved = await insertMovement(
          session,
          userId,
          {
            type: row.type,
            date: row.date,
            amount: row.amount,
            currency: row.currency.toUpperCase(),
            category: row.category || '',
            description: row.description,
            accountId: request.accountId,
            applyToBalances: true,
            confirmDuplicate: confirmed.has(row.row),
          },
          { source: 'import', importId, importKey },
        );
        moves.push({ movementId: saved.id, row: row.row, fingerprint: fingerprintOf(request.accountId, row) });
      }
      await Import.updateOne({ _id: batch._id }, { $set: { moves, imported: moves.length } }).session(session);
      return { id: importId, imported: moves.length, movementIds: moves.map((move) => move.movementId) };
    });
    if (!outcome.replayed) await recordSnapshot(userId);
    return outcome;
  } catch (error) {
    // El intento no guardó nada (la transacción se deshizo): queda constancia sin movimientos ni contenido.
    const code = error instanceof HttpError ? error.code || `http_${error.status}` : (error as { code?: number }).code === 11000 ? 'already_imported' : 'error';
    await Import.create({
      userId,
      accountId: request.accountId,
      fileName: request.fileName,
      fileKind: request.fileKind,
      fileHash: request.fileHash,
      part: request.part,
      parts: request.parts,
      rowCount: request.rows.length,
      status: 'failed',
      failure: code,
    }).catch(() => undefined);
    if ((error as { code?: number }).code === 11000) throw new HttpError(409, 'Alguna de estas filas ya se importó antes.', 'already_imported');
    throw error;
  }
}

export interface ImportSummary {
  id: string;
  createdAt: string;
  accountId: string;
  fileName: string;
  fileKind: string;
  part: number;
  parts: number;
  rowCount: number;
  imported: number;
  status: string;
  failure: string;
  undoneAt: string | null;
}

export async function importHistory(userId: string): Promise<ImportSummary[]> {
  const docs = await Import.find({ userId }).sort({ createdAt: -1 }).limit(50).lean();
  return docs.map((doc) => ({
    id: String(doc._id),
    createdAt: new Date(doc.createdAt as unknown as string).toISOString(),
    accountId: String(doc.accountId),
    fileName: doc.fileName || '',
    fileKind: doc.fileKind || 'other',
    part: doc.part || 1,
    parts: doc.parts || 1,
    rowCount: doc.rowCount,
    imported: doc.imported || 0,
    status: doc.status,
    failure: doc.failure || '',
    undoneAt: doc.undoneAt ? new Date(doc.undoneAt).toISOString() : null,
  }));
}

export async function undoImportOnce(userId: string, id: string, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string; removed: number }>> {
  const outcome = await idempotentTransaction(userId, idem, 200, async (session) => {
    const batch = await Import.findOne({ _id: id, userId }).session(session);
    if (!batch) throw new HttpError(404, 'Ese lote no existe.');
    const ids = batch.moves.map((move) => move.movementId);
    const [current, plans, receipts] = await Promise.all([
      Movement.find({ userId, _id: { $in: ids } }).select('_id fingerprint accountId receiptId limitOrderId').session(session).lean(),
      Plan.find({ $or: [{ 'cashMoves.movementId': { $in: ids } }, { 'buys.movementIds': { $in: ids } }, { 'tripExpenses.chargeMovementId': { $in: ids } }] }).select('name cashMoves buys tripExpenses').session(session).lean(),
      Receipt.find({ userId, 'lines.movementId': { $in: ids } }).select('_id lines').session(session).lean(),
    ]);
    const refs = new Map<string, string[]>();
    const addRef = (movementId: string, label: string) => refs.set(movementId, [...(refs.get(movementId) || []), label]);
    for (const plan of plans) {
      const label = `el plan «${plan.name}»`;
      for (const move of (plan.cashMoves || []) as { movementId: string }[]) if (ids.includes(move.movementId)) addRef(move.movementId, label);
      for (const buy of (plan.buys || []) as { movementIds?: string[] }[]) for (const movementId of buy.movementIds || []) if (ids.includes(movementId)) addRef(movementId, label);
      for (const expense of (plan.tripExpenses || []) as { chargeMovementId?: string }[]) if (expense.chargeMovementId && ids.includes(expense.chargeMovementId)) addRef(expense.chargeMovementId, label);
    }
    for (const receipt of receipts) for (const line of receipt.lines) if (ids.includes(line.movementId)) addRef(line.movementId, 'un tique');
    const byId = new Map(current.map((doc) => [String(doc._id), doc]));
    const problems = undoProblems(batch.status, batch.moves.map((move) => {
      const doc = byId.get(move.movementId);
      return {
        id: move.movementId,
        fingerprint: move.fingerprint,
        current: doc ? { fingerprint: String(doc.fingerprint || ''), accountId: String(doc.accountId), receiptId: doc.receiptId ? String(doc.receiptId) : null, limitOrderId: doc.limitOrderId ? String(doc.limitOrderId) : null } : null,
        referencedBy: refs.get(move.movementId) || [],
      };
    }));
    if (problems.length) throw new HttpError(409, `No se puede deshacer este lote: ${problems.join(' ')}`, 'undo_blocked');
    // Del más reciente al más antiguo: deshacer en orden inverso no deja saldos intermedios imposibles.
    for (const movementId of [...ids].reverse()) {
      try {
        await removeMovementInSession(session, userId, movementId);
      } catch (error) {
        if (error instanceof HttpError) throw new HttpError(409, `No se puede deshacer este lote: ${error.message}`, 'undo_blocked');
        throw error;
      }
    }
    batch.status = 'undone';
    batch.undoneAt = new Date();
    await batch.save({ session });
    return { id, removed: ids.length };
  });
  if (!outcome.replayed) await recordSnapshot(userId);
  return outcome;
}
