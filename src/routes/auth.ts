import crypto from 'crypto';
import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config, security } from '../config/env.js';
import { User } from '../models/User.js';
import { deleteUserData } from '../services/delete-user.js';
import { PushSub } from '../models/PushSub.js';
import { authenticateToken, signGate, signToken, type AuthRequest } from '../middleware/auth.js';
import { asyncRoute, ipKey, rateLimit } from '../http.js';
import { createSession, listSessions, refreshSession, revokeAllSessions, revokeSession, sessionActive } from '../auth/session-store.js';
import { clearRefreshCookie, readCookie, REFRESH_COOKIE, refreshCookie, type SessionPolicy } from '../auth/sessions.js';
import { verifySessionPayload, type TokenPayload } from '../auth/token-check.js';
import { HttpError } from '../http.js';
import { mailEnabled, sendPasswordCode, sendVerificationCode } from '../services/mail.js';
import { trackEvent } from '../services/analytics.js';
import { authenticationOptions, openWithPasskey, registrationOptions, storeRegistration } from '../services/passkey.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { asText } from '../validate.js';

const router = Router();
const UNKNOWN_PASSWORD_HASH = '$2a$12$Cnk5gueVsxDACTu16JeTWeqXoOM6vpckNWiBUm8m07sCpLTZqJwfC';

function attemptKey(field: 'login' | 'email') {
  return (req: { body?: Record<string, unknown> }) => {
    const raw = field === 'login' ? (req.body?.login ?? req.body?.email) : req.body?.email;
    const value = typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 160) : '';
    return `${field}:${value || 'vacio'}`;
  };
}

function publicUser(user: { _id: unknown; name: string; username?: string | null; email: string; theme?: string; timezone?: string; lockHash?: string | null; passkey?: boolean | null; emailVerifiedAt?: Date | null; terms?: { version?: string | null } | null }) {
  return {
    id: String(user._id),
    name: user.name,
    username: user.username || '',
    email: user.email,
    theme: user.theme || 'system',
    timezone: user.timezone || 'Europe/Madrid',
    lock: Boolean(user.lockHash),
    passkey: Boolean(user.passkey),
    // MACROFASE 08 (E): correo confirmado y versión de las condiciones aceptadas (null = ninguna).
    emailVerified: Boolean(user.emailVerifiedAt),
    terms: user.terms?.version || null,
  };
}

function asPin(value: unknown): string {
  const pin = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, 'El código son 4 números.');
  return pin;
}

async function assertPin(user: { lockHash?: string | null; lockTries?: number | null; lockUntil?: Date | null; save: () => Promise<unknown> }, pin: string) {
  if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
    throw new HttpError(429, 'Demasiados intentos. Espera un poco y vuelve a probarlo.');
  }
  const matches = await bcrypt.compare(pin, user.lockHash || UNKNOWN_PASSWORD_HASH);
  if (!user.lockHash || !matches) {
    user.lockTries = (user.lockTries || 0) + 1;
    if (user.lockTries >= 5) {
      user.lockUntil = new Date(Date.now() + 15 * 60 * 1000);
      user.lockTries = 0;
    }
    await user.save();
    throw new HttpError(401, 'El código no coincide.');
  }
  if (user.lockTries || user.lockUntil) {
    user.lockTries = 0;
    user.lockUntil = null;
    await user.save();
  }
}

function asUsername(value: unknown): string {
  const username = asText(value, 'El usuario', 24).toLowerCase();
  if (!/^[a-z][a-z0-9._-]{2,23}$/.test(username)) {
    throw new HttpError(400, 'El usuario empieza por una letra y tiene entre 3 y 24 caracteres.');
  }
  return username;
}

function codeHash(userId: string, code: string): string {
  return crypto.createHmac('sha256', config.jwtSecret).update(`${userId}:${code}`).digest('hex');
}

function codesMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * MACROFASE 06 (A): antes aceptaba cualquier token firmado (también el del código de bloqueo o uno de una
 * sesión ya cerrada). Ahora exige lo mismo que el resto de la API: token de sesión, versión vigente y sesión activa.
 */
async function userFromBearer(req: AuthRequest) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as TokenPayload;
    if (!payload.userId || payload.purpose === 'gate') return null;
    const user = await User.findById(payload.userId);
    if (!verifySessionPayload(payload, user ? { sessionVersion: user.sessionVersion ?? 0 } : null, security.legacyTokens).ok) return null;
    if (payload.sid && !(await sessionActive(payload.userId, payload.sid))) return null;
    return user;
  } catch {
    return null;
  }
}

/**
 * MACROFASE 06 (K): al cerrar las demás sesiones, los demás dispositivos dejan de recibir avisos (un móvil
 * perdido no sigue enseñando importes en la pantalla de bloqueo). Se conserva el de este navegador si lo indica.
 */
async function dropOtherPushDevices(userId: string, keepEndpoint: unknown): Promise<number> {
  const keep = typeof keepEndpoint === 'string' && keepEndpoint.startsWith('https://') && keepEndpoint.length <= 500 ? keepEndpoint : null;
  const result = await PushSub.deleteMany({ userId, ...(keep ? { endpoint: { $ne: keep } } : {}) });
  return result.deletedCount ?? 0;
}

function sessionPolicy(): SessionPolicy {
  return { accessTtlMinutes: security.accessTtlMinutes, idleDays: security.idleDays, maxDays: security.maxDays, raceGraceMs: 30_000 };
}

/**
 * MACROFASE 06 (B): emite la sesión. Sin AUTH_SESSIONS: exactamente el token de siempre. Con sesiones: token corto
 * con `sid` y token de renovación (en el cuerpo o, con AUTH_REFRESH_COOKIE, en cookie HttpOnly).
 */
async function issue(req: Request, res: Response, user: { _id: unknown; email: string; sessionVersion?: number | null }) {
  const id = String(user._id);
  const sv = user.sessionVersion ?? 0;
  if (!security.authSessions) return { token: signToken(id, user.email, sv) };
  const created = await createSession(id, req.get('user-agent'), sessionPolicy());
  const token = signToken(id, user.email, sv, created.sessionId);
  if (security.refreshCookie) {
    res.append('Set-Cookie', refreshCookie(created.refreshToken, security.maxDays * 86_400));
    return { token };
  }
  return { token, refreshToken: created.refreshToken };
}

router.post(
  '/register',
  rateLimit(10, 60 * 60 * 1000, ipKey('register')),
  rateLimit(4, 60 * 60 * 1000, attemptKey('email')),
  asyncRoute(async (req, res) => {
    const name = asText(req.body?.name, 'El nombre', 80);
    const email = asText(req.body?.email, 'El correo', 160).toLowerCase();
    const password = asText(req.body?.password, 'La contraseña', 200);
    const username = req.body?.username ? asUsername(req.body.username) : '';
    if (!email.includes('@') || !email.includes('.')) throw new HttpError(400, 'El correo no es válido.');
    if (password.length < 8) throw new HttpError(400, 'La contraseña necesita al menos 8 caracteres.');
    const existing = await User.findOne({ email });
    if (existing) throw new HttpError(400, 'Ese correo ya tiene cuenta.');
    if (username && (await User.findOne({ username }))) throw new HttpError(400, 'Ese usuario ya existe.');
    // MACROFASE 08 (E/L): versión de las condiciones aceptadas. Solo se exige con LEGAL_TERMS_REQUIRED=on, que no se
    // activa hasta que los textos jurídicos estén revisados (B058): no se hace aceptar un borrador.
    const terms = typeof req.body?.terms === 'string' && /^[\w.-]{1,40}$/.test(req.body.terms) ? req.body.terms : null;
    if (process.env.LEGAL_TERMS_REQUIRED === 'on' && !terms) throw new HttpError(400, 'Para crear la cuenta hay que aceptar las condiciones.');
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await User.create({ email, name, passwordHash, ...(username ? { username } : {}), ...(terms ? { terms: { version: terms, acceptedAt: new Date() } } : {}) });
    void trackEvent(String(user._id), 'register_completed', {});
    res.status(201).json({ ...(await issue(req, res, user)), user: publicUser(user) });
  }),
);

router.post(
  '/login',
  rateLimit(40, 15 * 60 * 1000, ipKey('login')),
  rateLimit(8, 15 * 60 * 1000, attemptKey('login')),
  asyncRoute(async (req, res) => {
    const login = asText(req.body?.login ?? req.body?.email, 'El correo o el usuario', 160).toLowerCase();
    const password = asText(req.body?.password, 'La contraseña', 200);
    const user = await User.findOne({ $or: [{ email: login }, { username: login }] }).select('+lockHash');
    const matches = await bcrypt.compare(password, user?.passwordHash || UNKNOWN_PASSWORD_HASH);
    if (!user || !matches) throw new HttpError(401, 'Usuario o contraseña incorrectos.');
    const id = String(user._id);
    res.json({
      ...(await issue(req, res, user)),
      user: publicUser(user),
      ...(user.lockHash ? { gate: signGate(id) } : {}),
    });
  }),
);

router.get(
  '/me',
  authenticateToken,
  asyncRoute(async (req, res) => {
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    res.json({ user: publicUser(user) });
  }),
);

router.post(
  '/password/code',
  rateLimit(15, 15 * 60 * 1000, ipKey('code')),
  rateLimit(5, 15 * 60 * 1000, attemptKey('email')),
  asyncRoute(async (req, res) => {
    if (!mailEnabled()) throw new HttpError(503, 'El envío de correo no está configurado en el servidor.');
    const sessionUser = await userFromBearer(req as AuthRequest);
    const email = sessionUser?.email || asText(req.body?.email, 'El correo', 160).toLowerCase();
    const user = sessionUser || (await User.findOne({ email }));
    if (user) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      user.resetCodeHash = codeHash(String(user._id), code);
      user.resetCodeExpires = new Date(Date.now() + 10 * 60 * 1000);
      user.resetCodeTries = 0;
      await user.save();
      try {
        await sendPasswordCode(user.email, code);
      } catch (error) {
        user.resetCodeHash = '';
        user.resetCodeExpires = new Date(0);
        user.resetCodeTries = 0;
        await user.save();
        throw error;
      }
    }
    res.json({ ok: true });
  }),
);

router.post(
  '/password/confirm',
  rateLimit(30, 15 * 60 * 1000, ipKey('confirm')),
  rateLimit(8, 15 * 60 * 1000, attemptKey('email')),
  asyncRoute(async (req, res) => {
    const email = asText(req.body?.email, 'El correo', 160).toLowerCase();
    const code = asText(req.body?.code, 'El código', 8).replace(/\s/g, '');
    const password = asText(req.body?.password, 'La contraseña', 200);
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'El código tiene 6 números.');
    if (password.length < 8) throw new HttpError(400, 'La contraseña necesita al menos 8 caracteres.');
    const user = await User.findOne({ email }).select('+lockHash');
    if (!user?.resetCodeHash || !user.resetCodeExpires || user.resetCodeExpires.getTime() < Date.now()) {
      throw new HttpError(400, 'El código ha caducado. Pide otro.');
    }
    if ((user.resetCodeTries || 0) >= 5) throw new HttpError(400, 'Demasiados intentos. Pide otro código.');
    if (!codesMatch(codeHash(String(user._id), code), user.resetCodeHash)) {
      user.resetCodeTries = (user.resetCodeTries || 0) + 1;
      await user.save();
      throw new HttpError(400, 'El código no coincide.');
    }
    user.passwordHash = await bcrypt.hash(password, 12);
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    user.resetCodeHash = '';
    user.resetCodeExpires = new Date(0);
    user.resetCodeTries = 0;
    await user.save();
    const id = String(user._id);
    // Cambiar la contraseña cierra todas las sesiones (también las de dispositivo) y deja de avisar a los
    // dispositivos que tenían sesión: al volver a entrar en cada uno, se suscribe de nuevo.
    await revokeAllSessions(id, 'password');
    await dropOtherPushDevices(id, null);
    res.json({
      ...(await issue(req, res, user)),
      user: publicUser(user),
      ...(user.lockHash ? { gate: signGate(id) } : {}),
    });
  }),
);

router.delete(
  '/me',
  authenticateToken,
  asyncRoute(async (req, res) => {
    if (req.body?.confirm !== 'borrar') throw new HttpError(400, 'Para borrar la cuenta hay que confirmarlo.');
    const userId = (req as AuthRequest).userId;
    if (!userId) throw new HttpError(401, 'La sesión no es válida.');
    const user = await User.findById(userId).select('_id');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    await deleteUserData(userId);
    if (security.refreshCookie) res.append('Set-Cookie', clearRefreshCookie());
    res.json({ ok: true });
  }),
);

router.patch(
  '/me',
  authenticateToken,
  asyncRoute(async (req, res) => {
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    if (req.body?.name != null) user.name = asText(req.body.name, 'El nombre', 80);
    if (req.body?.username != null) {
      const username = asUsername(req.body.username);
      const taken = await User.findOne({ username, _id: { $ne: user._id } });
      if (taken) throw new HttpError(400, 'Ese usuario ya existe.');
      user.username = username;
    }
    if (req.body?.theme != null) {
      if (!['light', 'dark', 'system'].includes(req.body.theme)) throw new HttpError(400, 'El tema no es válido.');
      user.theme = req.body.theme;
    }
    try {
      await user.save();
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && (error as { code?: number }).code === 11000) {
        throw new HttpError(400, 'Ese usuario ya existe.');
      }
      throw error;
    }
    res.json({ user: publicUser(user) });
  }),
);

function lockKey(req: { userId?: string }) {
  return `lock:${req.userId || 'sesion'}`;
}

router.post(
  '/lock',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const pin = asPin(req.body?.pin);
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    if (user.lockHash) await assertPin(user, asPin(req.body?.current));
    user.lockHash = await bcrypt.hash(pin, 12);
    user.lockTries = 0;
    user.lockUntil = null;
    await user.save();
    res.json({ user: publicUser(user), gate: signGate(String(user._id)) });
  }),
);

router.post(
  '/lock/open',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user?.lockHash) throw new HttpError(400, 'Todavía no hay código.');
    await assertPin(user, asPin(req.body?.pin));
    res.json({ gate: signGate(String(user._id)) });
  }),
);

router.post(
  '/lock/reset',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const password = asText(req.body?.password, 'La contraseña', 200);
    const pin = asPin(req.body?.pin);
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) throw new HttpError(401, 'La contraseña no coincide.');
    user.lockHash = await bcrypt.hash(pin, 12);
    user.lockTries = 0;
    user.lockUntil = null;
    await user.save();
    res.json({ user: publicUser(user), gate: signGate(String(user._id)) });
  }),
);

async function userForPasskey(req: AuthRequest, withKeys: boolean) {
  const fields = withKeys ? '+lockHash +passkeys +passkeyChallenge +passkeyChallengeAt' : '+lockHash';
  const user = await User.findById(req.userId).select(fields);
  if (!user) throw new HttpError(401, 'La sesión no es válida.');
  if (!user.lockHash) throw new HttpError(400, 'Todavía no hay código.');
  return user;
}

function assertGate(req: AuthRequest, userId: string) {
  const header = req.headers['x-balance-gate'];
  const token = typeof header === 'string' ? header : '';
  if (!token) throw new HttpError(401, 'Hace falta el código para guardar la huella.', 'lock');
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as { purpose?: string; userId?: string };
    if (payload.purpose !== 'gate' || payload.userId !== userId) throw new Error('gate');
  } catch {
    throw new HttpError(401, 'Hace falta el código para guardar la huella.', 'lock');
  }
}

router.post(
  '/passkey/register/options',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const authReq = req as AuthRequest;
    const user = await userForPasskey(authReq, true);
    assertGate(authReq, String(user._id));
    res.json(await registrationOptions(user, req.get('origin')));
  }),
);

router.post(
  '/passkey/register',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const authReq = req as AuthRequest;
    const user = await userForPasskey(authReq, true);
    assertGate(authReq, String(user._id));
    await storeRegistration(user, req.body as RegistrationResponseJSON, req.get('origin'));
    res.json({ user: publicUser(user) });
  }),
);

router.post(
  '/passkey/options',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const user = await userForPasskey(req as AuthRequest, true);
    res.json(await authenticationOptions(user, req.get('origin')));
  }),
);

router.post(
  '/passkey/open',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => lockKey(req as AuthRequest)),
  asyncRoute(async (req, res) => {
    const user = await userForPasskey(req as AuthRequest, true);
    await openWithPasskey(user, req.body as AuthenticationResponseJSON, req.get('origin'));
    res.json({ gate: signGate(String(user._id)) });
  }),
);

// ─── MACROFASE 06 (B): sesiones, cierre de sesión y cambio de contraseña ─────────────────────────────

/** Renueva el token de acceso. Solo con AUTH_SESSIONS=on. */
router.post(
  '/refresh',
  rateLimit(60, 15 * 60 * 1000, ipKey('refresh')),
  asyncRoute(async (req, res) => {
    if (!security.authSessions) throw new HttpError(404, 'No disponible.');
    // Con cookie, se exige además una cabecera propia: un formulario de otro sitio no puede ponerla.
    const fromCookie = security.refreshCookie ? readCookie(req.headers.cookie, REFRESH_COOKIE) : '';
    if (security.refreshCookie && req.get('x-balance-refresh') !== '1') throw new HttpError(403, 'Petición no válida.');
    const presented = fromCookie || req.body?.refreshToken;
    const result = await refreshSession(presented, sessionPolicy());
    if (!result.ok) {
      if (result.reason === 'race') throw new HttpError(409, 'La sesión se está renovando en otra pestaña.', 'refresh_race');
      if (security.refreshCookie) res.append('Set-Cookie', clearRefreshCookie());
      throw new HttpError(401, 'La sesión ha caducado. Vuelve a entrar.', 'refresh_invalid');
    }
    const user = await User.findById(result.userId).select('email sessionVersion');
    if (!user) {
      await revokeSession(result.userId, result.sessionId, 'account');
      throw new HttpError(401, 'La sesión ha caducado. Vuelve a entrar.', 'refresh_invalid');
    }
    const token = signToken(result.userId, user.email, user.sessionVersion ?? 0, result.sessionId);
    if (security.refreshCookie) {
      res.append('Set-Cookie', refreshCookie(result.refreshToken, security.maxDays * 86_400));
      res.json({ token });
      return;
    }
    res.json({ token, refreshToken: result.refreshToken });
  }),
);

/** Cierra la sesión de este dispositivo en el servidor (con sesiones). Sin sesiones, no hay nada que revocar. */
router.post(
  '/logout',
  authenticateToken,
  asyncRoute(async (req, res) => {
    const authReq = req as AuthRequest;
    if (authReq.sessionId) await revokeSession(authReq.userId!, authReq.sessionId, 'logout');
    if (security.refreshCookie) res.append('Set-Cookie', clearRefreshCookie());
    res.json({ ok: true });
  }),
);

/**
 * Cierra la sesión en todos los dispositivos (funciona también sin AUTH_SESSIONS: invalida los tokens de 365 días
 * subiendo la versión de sesión). Este dispositivo recibe un token nuevo y sigue dentro.
 */
router.post(
  '/logout-all',
  authenticateToken,
  rateLimit(10, 60 * 60 * 1000, (req) => `logout-all:${(req as AuthRequest).userId}`),
  asyncRoute(async (req, res) => {
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    await user.save();
    await revokeAllSessions(String(user._id), 'logout-all');
    await dropOtherPushDevices(String(user._id), req.body?.keepEndpoint);
    res.json({ ...(await issue(req, res, user)), user: publicUser(user) });
  }),
);

router.get(
  '/sessions',
  authenticateToken,
  asyncRoute(async (req, res) => {
    const authReq = req as AuthRequest;
    if (!security.authSessions) {
      res.json({ mode: 'legacy', sessions: [] });
      return;
    }
    res.json({ mode: 'sessions', sessions: await listSessions(authReq.userId!, authReq.sessionId || null) });
  }),
);

router.delete(
  '/sessions/:id',
  authenticateToken,
  rateLimit(30, 15 * 60 * 1000, (req) => `sessions:${(req as AuthRequest).userId}`),
  asyncRoute(async (req, res) => {
    const authReq = req as AuthRequest;
    // El filtro incluye el usuario: una sesión ajena responde igual que una inexistente.
    const done = await revokeSession(authReq.userId!, String(req.params.id), 'revoked');
    if (!done) throw new HttpError(404, 'Esa sesión no existe o ya está cerrada.');
    res.json({ ok: true });
  }),
);

/** Cambia la contraseña con la actual. Cierra todas las demás sesiones. */
router.post(
  '/password',
  authenticateToken,
  rateLimit(8, 15 * 60 * 1000, (req) => `password:${(req as AuthRequest).userId}`),
  asyncRoute(async (req, res) => {
    const current = asText(req.body?.current, 'La contraseña actual', 200);
    const password = asText(req.body?.password, 'La contraseña', 200);
    if (password.length < 8) throw new HttpError(400, 'La contraseña necesita al menos 8 caracteres.');
    if (Buffer.byteLength(password, 'utf8') > 72) throw new HttpError(400, 'La contraseña es demasiado larga (máximo 72 bytes).');
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    if (!(await bcrypt.compare(current, user.passwordHash))) throw new HttpError(401, 'La contraseña actual no coincide.');
    user.passwordHash = await bcrypt.hash(password, 12);
    user.sessionVersion = (user.sessionVersion || 0) + 1;
    await user.save();
    await revokeAllSessions(String(user._id), 'password');
    await dropOtherPushDevices(String(user._id), req.body?.keepEndpoint);
    res.json({ ...(await issue(req, res, user)), user: publicUser(user) });
  }),
);

// ─── MACROFASE 08 (E.1): verificación del correo ───────────────────────────────────────────────────
// No bloquea el uso de la app: sirve para recuperar la cuenta y, más adelante, para la facturación.

router.post(
  '/email/code',
  authenticateToken,
  rateLimit(5, 15 * 60 * 1000, (req) => `email-code:${(req as AuthRequest).userId}`),
  asyncRoute(async (req, res) => {
    const user = await User.findById((req as AuthRequest).userId);
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    if (user.emailVerifiedAt) {
      res.json({ ok: true, verified: true });
      return;
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    user.emailCodeHash = codeHash(`verify:${String(user._id)}`, code);
    user.emailCodeExpires = new Date(Date.now() + 15 * 60 * 1000);
    user.emailCodeTries = 0;
    await user.save();
    try {
      const delivery = await sendVerificationCode(user.email, code);
      res.json({ ok: true, delivered: delivery.delivered, ...(delivery.devCode ? { devCode: delivery.devCode } : {}) });
    } catch (error) {
      user.emailCodeHash = '';
      user.emailCodeExpires = new Date(0);
      await user.save();
      throw error;
    }
  }),
);

router.post(
  '/email/confirm',
  authenticateToken,
  rateLimit(10, 15 * 60 * 1000, (req) => `email-confirm:${(req as AuthRequest).userId}`),
  asyncRoute(async (req, res) => {
    const code = asText(req.body?.code, 'El código', 8).replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'El código tiene 6 números.');
    const user = await User.findById((req as AuthRequest).userId).select('+lockHash');
    if (!user) throw new HttpError(401, 'La sesión no es válida.');
    if (!user.emailCodeHash || !user.emailCodeExpires || user.emailCodeExpires.getTime() < Date.now()) throw new HttpError(400, 'El código ha caducado. Pide otro.');
    if ((user.emailCodeTries || 0) >= 5) throw new HttpError(400, 'Demasiados intentos. Pide otro código.');
    if (!codesMatch(codeHash(`verify:${String(user._id)}`, code), user.emailCodeHash)) {
      user.emailCodeTries = (user.emailCodeTries || 0) + 1;
      await user.save();
      throw new HttpError(400, 'El código no coincide.');
    }
    user.emailVerifiedAt = new Date();
    user.emailCodeHash = '';
    user.emailCodeExpires = new Date(0);
    user.emailCodeTries = 0;
    await user.save();
    res.json({ ok: true, user: publicUser(user) });
  }),
);

export default router;
