import type { NextFunction, Request, Response } from 'express';

export class HttpError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function asyncRoute(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

/**
 * MACROFASE 06 (E): almacén de límites intercambiable.
 *
 * `hit` registra un intento y dice si cabe. El de memoria (por defecto) es exactamente el de siempre:
 * ventana deslizante por proceso. Con varias instancias, cada una contaría por su lado; para eso existe
 * un almacén compartido (`RATE_LIMIT_STORE=mongo`, ver ops/rate-store-mongo.ts). Si el compartido falla,
 * se cuenta en memoria: nunca se deja pasar todo ni se bloquea a quien usa la app con normalidad.
 */
export type RateVerdict = { allowed: boolean; retryAfterMs: number };
export interface RateStore {
  hit(key: string, max: number, windowMs: number, now: number): RateVerdict | Promise<RateVerdict>;
}

export class MemoryRateStore implements RateStore {
  private hits = new Map<string, number[]>();

  hit(key: string, max: number, windowMs: number, now: number): RateVerdict {
    const recent = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      this.hits.set(key, recent);
      return { allowed: false, retryAfterMs: Math.max(1000, windowMs - (now - recent[0])) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 5000) {
      for (const [stored, times] of this.hits) {
        if (times.every((t) => now - t >= windowMs)) this.hits.delete(stored);
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  size(): number {
    return this.hits.size;
  }
}

const memoryStore = new MemoryRateStore();
let sharedStore: RateStore | null = null;
let rateEvents: ((event: { key: string; scope: string }) => void) | null = null;

/** Activa un almacén compartido (lo llama index.ts si RATE_LIMIT_STORE=mongo). `null` vuelve a memoria. */
export function useRateStore(store: RateStore | null): void {
  sharedStore = store;
}

/** Observabilidad: se avisa de cada rechazo, sin la clave completa en los registros (la decide quien escucha). */
export function onRateLimited(listener: typeof rateEvents): void {
  rateEvents = listener;
}

function reject(res: Response, retryAfterMs: number, message: string) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  res.status(429).json({ error: message, code: 'rate_limited' });
}

export function rateLimit(
  max: number,
  windowMs: number,
  keyOf: (req: Request) => string = (req) => req.ip || 'local',
  message = 'Demasiados intentos. Espera un minuto y vuelve a probarlo.',
) {
  const scope = `${max}:${windowMs}`;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${scope}:${keyOf(req)}`;
    const now = Date.now();
    const decide = (verdict: RateVerdict) => {
      if (!verdict.allowed) {
        rateEvents?.({ key, scope });
        reject(res, verdict.retryAfterMs, message);
        return;
      }
      next();
    };
    if (!sharedStore) {
      decide(memoryStore.hit(key, max, windowMs, now));
      return;
    }
    Promise.resolve()
      .then(() => sharedStore!.hit(key, max, windowMs, now))
      .catch(() => memoryStore.hit(key, max, windowMs, now))
      .then(decide, next);
  };
}

/** IP del cliente según `trust proxy`. Con la API expuesta sin proxy delante, se puede falsificar: ver BALANCE_M06. */
export function ipKey(prefix: string) {
  return (req: Request) => `${prefix}:ip:${req.ip || 'local'}`;
}

/**
 * MACROFASE 06 (E): concurrencia limitada para operaciones caras (exportaciones, informes, importaciones).
 * Por clave (normalmente el usuario) y en total para el proceso. Rechaza con 429 en vez de encolar:
 * así no se acumula memoria ni se alarga la espera de nadie.
 */
export function concurrencyLimit(perKey: number, total: number, keyOf: (req: Request) => string) {
  const running = new Map<string, number>();
  let all = 0;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyOf(req);
    const mine = running.get(key) || 0;
    if (mine >= perKey || all >= total) {
      reject(res, 2000, 'Ya hay una operación igual en marcha. Espera a que termine.');
      return;
    }
    running.set(key, mine + 1);
    all += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      all -= 1;
      const left = (running.get(key) || 1) - 1;
      if (left <= 0) running.delete(key);
      else running.set(key, left);
    };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}
