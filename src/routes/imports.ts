import { Router } from 'express';
import { authenticateToken, requireGate, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, concurrencyLimit, HttpError, rateLimit } from '../http.js';
import { asDay, asId, asMoney, asText, asTicker } from '../validate.js';
import { IMPORT_BATCH_MAX, IMPORT_FILE_KINDS, IMPORT_TYPES, type ImportCandidate, type ImportType } from '../domain/imports.js';
import { idempotencyOf, sendOutcome } from '../services/idempotency.js';
import { importHistory, importOnce, previewImport, undoImportOnce } from '../services/imports.js';

/** 5.E — /api/imports: vista previa (solo lectura), lote atómico con clave, historial y deshacer con clave. */
const router = Router();
router.use(authenticateToken);
router.use(requireGate);

// MACROFASE 06 (E): importar valida y escribe lotes grandes. Límite holgado por persona y sin dos lotes a la vez.
const perUser = (req: unknown) => `imports:${(req as AuthRequest).userId || 'x'}`;
router.post('*', rateLimit(120, 60 * 60 * 1000, perUser, 'Has hecho muchas importaciones seguidas. Espera un rato.'), concurrencyLimit(2, 8, perUser));
router.delete('*', rateLimit(120, 60 * 60 * 1000, perUser, 'Has hecho muchas importaciones seguidas. Espera un rato.'), concurrencyLimit(2, 8, perUser));

const owner = (req: AuthRequest) => req.userId as string;

function readHash(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[a-f0-9]{16,128}$/i.test(raw)) throw new HttpError(400, 'Falta la huella del archivo.', 'invalid_batch');
  return raw.toLowerCase();
}

function readRows(raw: unknown, preview: boolean): ImportCandidate[] {
  if (!Array.isArray(raw)) throw new HttpError(400, 'No hay filas que importar.', 'invalid_batch');
  if (raw.length > IMPORT_BATCH_MAX) throw new HttpError(413, `Un lote admite como mucho ${IMPORT_BATCH_MAX} filas. Divide el archivo en varios lotes.`, 'batch_too_large');
  return raw.map((item, index) => {
    const value = (item || {}) as Record<string, unknown>;
    const row = Number(value.row);
    if (!Number.isInteger(row) || row < 1) throw new HttpError(400, `La fila ${index + 1} no tiene número.`, 'invalid_batch');
    const type = value.type as ImportType;
    // El tipo lo elige el usuario: sin tipo explícito no se guarda (en la vista previa se admite como gasto provisional).
    if (!IMPORT_TYPES.includes(type)) {
      if (!preview) throw new HttpError(400, `Elige si la fila ${row} es ingreso o gasto.`, 'type_required');
    }
    const externalId = value.externalId == null || value.externalId === '' ? null : asText(value.externalId, 'El identificador del banco', 120);
    return {
      row,
      date: asDay(value.date, `La fecha de la fila ${row}`),
      amount: asMoney(value.amount, `El importe de la fila ${row}`),
      type: IMPORT_TYPES.includes(type) ? type : 'expense',
      description: asText(value.description, `El concepto de la fila ${row}`, 200, false),
      currency: asTicker(value.currency || 'EUR'),
      category: asText(value.category, `La categoría de la fila ${row}`, 80, false),
      externalId,
    };
  });
}

router.post(
  '/preview',
  asyncRoute(async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const accountId = asId(body.accountId, 'La cuenta') as string;
    res.json(await previewImport(owner(req as AuthRequest), accountId, readHash(body.fileHash), readRows(body.rows, true)));
  }),
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const fileKind = IMPORT_FILE_KINDS.includes(body.fileKind as (typeof IMPORT_FILE_KINDS)[number]) ? (body.fileKind as (typeof IMPORT_FILE_KINDS)[number]) : 'other';
    const parts = Math.max(1, Math.min(200, Number(body.parts) || 1));
    const request = {
      accountId: asId(body.accountId, 'La cuenta') as string,
      fileName: asText(body.fileName, 'El nombre del archivo', 120, false).replace(/[\\/]/g, '_'),
      fileKind,
      fileHash: readHash(body.fileHash),
      part: Math.max(1, Math.min(parts, Number(body.part) || 1)),
      parts,
      rows: readRows(body.rows, false),
      confirmed: Array.isArray(body.confirmed) ? body.confirmed.map(Number).filter((n) => Number.isInteger(n)) : [],
    };
    const userId = owner(req as AuthRequest);
    sendOutcome(res, await importOnce(userId, request, idempotencyOf(req, 'POST /api/imports', { ...request })));
  }),
);

router.get(
  '/',
  asyncRoute(async (req, res) => {
    res.json({ imports: await importHistory(owner(req as AuthRequest)) });
  }),
);

router.delete(
  '/:id',
  asyncRoute(async (req, res) => {
    const id = asId(req.params.id, 'El lote') as string;
    sendOutcome(res, await undoImportOnce(owner(req as AuthRequest), id, idempotencyOf(req, `DELETE /api/imports/${id}`, {})));
  }),
);

export default router;
