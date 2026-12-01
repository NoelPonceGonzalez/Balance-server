import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { HttpError } from '../http.js';
import { IdempotencyRecord } from '../models/IdempotencyRecord.js';
import {
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_TTL_MS,
  isDuplicateKeyError,
  priorDecision,
  readIdempotencyKey,
  requestFingerprint,
} from '../domain/idempotency.js';

type Session = mongoose.ClientSession;

export interface IdempotencyRequest {
  key: string;
  scope: string;
  requestHash: string;
}

export interface Outcome<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/** Lee la cabecera `Idempotency-Key`. Sin ella devuelve null: los clientes antiguos siguen funcionando igual. */
export function idempotencyOf(req: Request, scope: string, payload: unknown): IdempotencyRequest | null {
  const check = readIdempotencyKey(req.headers[IDEMPOTENCY_HEADER]);
  if (!check.ok) throw new HttpError(400, check.error, 'idempotency_key');
  if (!check.key) return null;
  return { key: check.key, scope, requestHash: requestFingerprint(scope, payload) };
}

export function sendOutcome<T>(res: Response, outcome: Outcome<T>) {
  if (outcome.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(outcome.status).json(outcome.body);
}

let indexesReady: Promise<unknown> | null = null;

/**
 * El índice único es la protección frente a peticiones simultáneas: sin él no se acepta ninguna operación con clave.
 * Si no se puede crear, la petición falla (500) en lugar de arriesgarse a duplicar.
 */
function ensureIndexes(): Promise<unknown> {
  if (!indexesReady) {
    indexesReady = (async () => {
      await IdempotencyRecord.init();
      // Explícito aunque `autoIndex` esté desactivado en algún entorno; si no queda el índice único, no se sigue.
      await IdempotencyRecord.createIndexes();
      const indexes = await IdempotencyRecord.collection.indexes();
      if (!indexes.some((index) => index.name === 'user_key_unique' && index.unique === true)) {
        throw new Error('Falta el índice único de idempotencia (pat_idempotency.user_key_unique).');
      }
    })().catch((error) => {
      indexesReady = null;
      throw error;
    });
  }
  return indexesReady;
}

function mismatch(): HttpError {
  return new HttpError(422, 'Esa clave de operación ya se usó con otros datos. Vuelve a intentarlo desde el formulario.', 'idempotency_mismatch');
}

function fromPrior<T>(prior: { requestHash: string; status: number; body?: unknown }, request: IdempotencyRequest): Outcome<T> {
  const decision = priorDecision(prior, request.requestHash);
  if (decision === 'mismatch') throw mismatch();
  if (decision === 'pending') throw new HttpError(409, 'Esa operación todavía se está guardando. Espera un momento.', 'idempotency_pending');
  return { status: prior.status, body: (prior.body ?? null) as T, replayed: true };
}

/** Lo que se guarda se devuelve tal cual en los reintentos: sin ObjectId ni Date, el mismo JSON que la primera vez. */
function jsonSafe<T>(body: T): T {
  return body === undefined ? (null as T) : (JSON.parse(JSON.stringify(body)) as T);
}

/**
 * Ejecuta `work` en una transacción. Con clave:
 *  1. busca la clave del usuario; si existe y coincide la huella, devuelve la respuesta guardada sin ejecutar nada;
 *  2. si no existe, la reserva (insert con índice único) antes de tocar el saldo;
 *  3. ejecuta la operación y guarda la respuesta en el mismo registro, dentro de la misma transacción.
 * Si la operación falla, la transacción se deshace entera (registro incluido) y la clave queda libre para reintentar.
 * Dos peticiones simultáneas con la misma clave chocan en el índice: MongoDB reintenta la segunda (conflicto
 * transitorio) y, ya confirmada la primera, la segunda ve el registro y devuelve su respuesta.
 */
export async function idempotentTransaction<T>(
  userId: string,
  request: IdempotencyRequest | null,
  status: number,
  work: (session: Session) => Promise<T>,
): Promise<Outcome<T>> {
  if (request) await ensureIndexes();
  const session = await mongoose.startSession();
  try {
    const box: { outcome: Outcome<T> | null } = { outcome: null };
    await session.withTransaction(async () => {
      box.outcome = null;
      if (request) {
        const prior = await IdempotencyRecord.findOne({ userId, key: request.key }).session(session).lean();
        if (prior) {
          box.outcome = fromPrior<T>(prior, request);
          return;
        }
        await IdempotencyRecord.create(
          [{ userId, key: request.key, scope: request.scope, requestHash: request.requestHash, status: 0, body: null, expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS) }],
          { session },
        );
      }
      const body = jsonSafe(await work(session));
      if (request) {
        await IdempotencyRecord.updateOne({ userId, key: request.key }, { $set: { status, body } }).session(session);
      }
      box.outcome = { status, body, replayed: false };
    });
    if (!box.outcome) throw new Error('La transacción terminó sin resultado.');
    return box.outcome;
  } catch (error) {
    // La otra petición con la misma clave ganó y ya está confirmada: se devuelve su resultado.
    if (request && isDuplicateKeyError(error)) {
      const prior = await IdempotencyRecord.findOne({ userId, key: request.key }).lean();
      if (prior) return fromPrior<T>(prior, request);
    }
    throw error;
  } finally {
    await session.endSession();
  }
}
