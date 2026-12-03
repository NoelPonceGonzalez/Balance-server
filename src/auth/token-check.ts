/** MACROFASE 06 (A/B): comprobación pura del contenido de un token de sesión (sin firma ni base de datos). */
export type TokenPayload = { userId?: string; email?: string; sv?: number; purpose?: string; sid?: string };

export type SessionVerdict = { ok: true } | { ok: false; message: string; code: 'invalid' | 'closed' | 'session_required' };

export function verifySessionPayload(
  payload: TokenPayload | null | undefined,
  user: { sessionVersion: number } | null,
  legacyTokens: boolean,
): SessionVerdict {
  if (!payload?.userId || payload.purpose === 'gate') return { ok: false, message: 'La sesión no es válida.', code: 'invalid' };
  if (!user) return { ok: false, message: 'La sesión no es válida.', code: 'invalid' };
  if ((payload.sv ?? 0) !== (user.sessionVersion ?? 0)) return { ok: false, message: 'La sesión se ha cerrado.', code: 'closed' };
  if (!payload.sid && !legacyTokens) {
    return { ok: false, message: 'La sesión ha caducado. Vuelve a entrar.', code: 'session_required' };
  }
  return { ok: true };
}
