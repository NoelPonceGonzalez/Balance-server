import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config, security } from '../config/env.js';
import { User } from '../models/User.js';
import { sessionActive } from '../auth/session-store.js';
import { verifySessionPayload, type TokenPayload } from '../auth/token-check.js';

export interface AuthRequest extends Request {
  userId?: string;
  /** MACROFASE 06: sesión del dispositivo (solo con AUTH_SESSIONS=on y tokens nuevos). */
  sessionId?: string;
}

export const authenticateToken = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'Tienes que iniciar sesión.' });
    return;
  }
  jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }, (err, decoded) => {
    void (async () => {
      if (err) {
        // `code` permite al cliente renovar con sesiones; el estado (403) y el texto son los de siempre.
        const expired = err.name === 'TokenExpiredError';
        res.status(403).json({ error: 'La sesión ha caducado. Vuelve a entrar.', ...(expired ? { code: 'expired' } : {}) });
        return;
      }
      const payload = decoded as TokenPayload;
      const user = payload.userId && payload.purpose !== 'gate' ? await User.findById(payload.userId).select('sessionVersion') : null;
      const verdict = verifySessionPayload(payload, user ? { sessionVersion: user.sessionVersion ?? 0 } : null, security.legacyTokens);
      if (!verdict.ok) {
        res.status(403).json({ error: verdict.message, code: verdict.code });
        return;
      }
      if (payload.sid && !(await sessionActive(payload.userId!, payload.sid))) {
        res.status(403).json({ error: 'La sesión se ha cerrado.', code: 'revoked' });
        return;
      }
      req.userId = payload.userId;
      if (payload.sid) req.sessionId = payload.sid;
      next();
    })().catch(next);
  });
};

/**
 * Token de acceso. Sin sesión (modo de siempre): 365 días. Con sesión (AUTH_SESSIONS=on): vida corta y `sid`,
 * y la continuidad la da el token de renovación.
 */
export function signToken(userId: string, email: string, sv = 0, sid: string | null = null): string {
  if (sid) {
    return jwt.sign({ userId, email, sv, sid }, config.jwtSecret, { expiresIn: `${security.accessTtlMinutes}m`, algorithm: 'HS256' });
  }
  return jwt.sign({ userId, email, sv }, config.jwtSecret, { expiresIn: '365d', algorithm: 'HS256' });
}

/** Vale solo para leer el dinero, y solo después del código. No sirve para entrar. */
export function signGate(userId: string): string {
  return jwt.sign({ userId, purpose: 'gate' }, config.jwtSecret, { expiresIn: '12h', algorithm: 'HS256' });
}

export function requireGate(req: AuthRequest, res: Response, next: NextFunction): void {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Tienes que iniciar sesión.' });
    return;
  }
  void (async () => {
    const user = await User.findById(userId).select('+lockHash');
    if (!user?.lockHash) {
      next();
      return;
    }
    const header = req.headers['x-balance-gate'];
    const token = typeof header === 'string' ? header : '';
    if (!token) {
      res.status(401).json({ error: 'Hace falta el código para ver los datos.', code: 'lock' });
      return;
    }
    jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }, (err, decoded) => {
      const payload = decoded as TokenPayload;
      if (err || payload.purpose !== 'gate' || payload.userId !== userId) {
        res.status(401).json({ error: 'Hace falta el código para ver los datos.', code: 'lock' });
        return;
      }
      next();
    });
  })().catch(next);
}
