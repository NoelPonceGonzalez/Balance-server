import mongoose from 'mongoose';
import { AuthSession } from '../models/AuthSession.js';
import {
  composeToken,
  decideRefresh,
  deviceLabel,
  hashSecret,
  newSecret,
  parseToken,
  rotatedPrevious,
  type SessionPolicy,
  type StoredSession,
} from './sessions.js';

const PURGE_AFTER_MS = 14 * 86_400_000;

export type RefreshResult =
  | { ok: true; userId: string; sessionId: string; refreshToken: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'revoked' | 'reuse' | 'race' };

function stored(row: Record<string, unknown> | null): StoredSession | null {
  if (!row) return null;
  return {
    id: String(row._id),
    userId: String(row.userId),
    currentHash: String(row.currentHash),
    previous: (row.previous as { hash: string; at: Date }[]) || [],
    createdAt: row.createdAt as Date,
    lastUsedAt: row.lastUsedAt as Date,
    expiresAt: row.expiresAt as Date,
    revokedAt: (row.revokedAt as Date | null) ?? null,
  };
}

export async function createSession(userId: string, userAgent: unknown, policy: SessionPolicy, now = new Date()) {
  const secret = newSecret();
  const expiresAt = new Date(now.getTime() + policy.maxDays * 86_400_000);
  const row = await AuthSession.create({
    userId,
    currentHash: hashSecret(secret),
    label: deviceLabel(userAgent),
    lastUsedAt: now,
    expiresAt,
    purgeAt: new Date(expiresAt.getTime() + PURGE_AFTER_MS),
  });
  return { sessionId: String(row._id), refreshToken: composeToken(String(row._id), secret) };
}

/**
 * Rota el secreto de forma atómica: la actualización exige que el resumen actual siga siendo el presentado,
 * así dos renovaciones simultáneas no pueden ganar las dos.
 */
export async function refreshSession(raw: unknown, policy: SessionPolicy, now = new Date()): Promise<RefreshResult> {
  const parsed = parseToken(raw);
  if (!parsed) return { ok: false, reason: 'invalid' };
  const row = stored((await AuthSession.findById(parsed.sessionId).lean()) as Record<string, unknown> | null);
  const decision = decideRefresh(row, parsed.secret, now.getTime(), policy);
  if (decision.kind === 'reuse') {
    await revokeSession(row!.userId, row!.id, 'reuse', now);
    return { ok: false, reason: 'reuse' };
  }
  if (decision.kind === 'expired') {
    await revokeSession(row!.userId, row!.id, 'expired', now);
    return { ok: false, reason: 'expired' };
  }
  if (decision.kind !== 'rotate') return { ok: false, reason: decision.kind };
  const secret = newSecret();
  const updated = await AuthSession.updateOne(
    { _id: row!.id, currentHash: row!.currentHash, revokedAt: null },
    { $set: { currentHash: hashSecret(secret), previous: rotatedPrevious(row!, now), lastUsedAt: now } },
  );
  if (updated.modifiedCount !== 1) return { ok: false, reason: 'race' };
  return { ok: true, userId: row!.userId, sessionId: row!.id, refreshToken: composeToken(row!.id, secret) };
}

export async function sessionActive(userId: string, sessionId: string, now = new Date()): Promise<boolean> {
  if (!mongoose.isValidObjectId(sessionId)) return false;
  const row = await AuthSession.findOne({ _id: sessionId, userId }).select('revokedAt expiresAt').lean();
  return Boolean(row && !row.revokedAt && row.expiresAt.getTime() > now.getTime());
}

export async function revokeSession(userId: string, sessionId: string, reason: string, now = new Date()): Promise<boolean> {
  if (!mongoose.isValidObjectId(sessionId)) return false;
  const result = await AuthSession.updateOne(
    { _id: sessionId, userId, revokedAt: null },
    { $set: { revokedAt: now, reason, purgeAt: new Date(now.getTime() + PURGE_AFTER_MS) } },
  );
  return result.modifiedCount === 1;
}

export async function revokeAllSessions(userId: string, reason: string, exceptId: string | null = null, now = new Date()): Promise<number> {
  const filter: Record<string, unknown> = { userId, revokedAt: null };
  if (exceptId && mongoose.isValidObjectId(exceptId)) filter._id = { $ne: exceptId };
  const result = await AuthSession.updateMany(filter, { $set: { revokedAt: now, reason, purgeAt: new Date(now.getTime() + PURGE_AFTER_MS) } });
  return result.modifiedCount;
}

export async function listSessions(userId: string, currentId: string | null) {
  const rows = await AuthSession.find({ userId, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ lastUsedAt: -1 })
    .limit(50)
    .select('label createdAt lastUsedAt')
    .lean();
  return rows.map((row) => ({
    id: String(row._id),
    label: row.label,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    current: currentId === String(row._id),
  }));
}
