/**
 * MACROFASE 04 (A.5) — Presupuestos con reserva previa. Antes de cada llamada de pago se reserva el peor caso en todos
 * los ámbitos a la vez (usuario/día, usuario/mes, usuario+funcionalidad/día, global/día, global/mes y ejecuciones del
 * usuario al día); si alguno no cabe, no se reserva nada y no se llama. Al terminar se concilia con el coste real. Solo
 * se libera si el proveedor contestó con un error (no generó nada); si pudo cobrar sin saberse cuánto (corte, tiempo
 * agotado, cancelación), la reserva queda incierta con el peor caso hasta conciliarla (MACROFASE 05, I.6). Dos
 * peticiones simultáneas no pueden pasar ambas un límite.
 *
 * `BudgetLedger` es la interfaz; aquí está la implementación en memoria (pruebas y un solo proceso). La de MongoDB
 * (store-mongo.ts) hace lo mismo con incrementos condicionales atómicos.
 */
import type { AiLimits } from './config.js';
import { MICRO } from './cost.js';
import type { Feature } from './types.js';

export type BudgetScope = 'user-day' | 'user-month' | 'feature-day' | 'global-day' | 'global-month' | 'user-runs';

export interface ReserveInput {
  userId: string;
  feature: Feature;
  /** Micro-USD del peor caso. */
  amount: number;
  /** Día y mes del periodo (AAAA-MM-DD, AAAA-MM). */
  day: string;
  month: string;
  limits: AiLimits;
}

export type ReserveResult =
  | { ok: true; id: string }
  | { ok: false; scope: BudgetScope };

export interface BudgetLedger {
  reserve(input: ReserveInput): Promise<ReserveResult>;
  /** Concilia: deja en los contadores el coste real (puede ser menor o, raramente, mayor que lo reservado). */
  settle(id: string, actualMicro: number): Promise<void>;
  /** Devuelve todo lo reservado (la llamada no llegó a consumir). */
  release(id: string): Promise<void>;
  /**
   * MACROFASE 05 (I.6): la llamada pudo cobrarse pero no se sabe cuánto (corte de red, tiempo agotado, cancelación o
   * flujo interrumpido). Se queda todo lo reservado (el peor caso) y la reserva pasa a «incierta» hasta conciliarla.
   */
  hold(id: string, reason: string): Promise<void>;
  /** Concilia una reserva incierta con el coste confirmado (p. ej. el del panel del proveedor). */
  reconcile(id: string, actualMicro: number): Promise<boolean>;
  /** Consumo actual del usuario (micro-USD) para mostrar lo disponible. */
  usage(userId: string, day: string, month: string): Promise<{ day: number; month: number; runs: number }>;
}

/** Claves y topes de cada ámbito para una reserva. Los ámbitos de coste en micro-USD; el de ejecuciones en unidades. */
export function scopesFor(input: Pick<ReserveInput, 'userId' | 'feature' | 'day' | 'month' | 'limits'>): { scope: BudgetScope; key: string; limit: number; unit: 'micro' | 'runs' }[] {
  const { userId, feature, day, month, limits } = input;
  const micro = (usd: number) => Math.floor(usd * MICRO);
  return [
    { scope: 'user-day', key: `u:${userId}:d:${day}`, limit: micro(limits.userDailyUsd), unit: 'micro' },
    { scope: 'user-month', key: `u:${userId}:m:${month}`, limit: micro(limits.userMonthlyUsd), unit: 'micro' },
    { scope: 'feature-day', key: `u:${userId}:f:${feature}:d:${day}`, limit: micro(limits.featureDailyUsd[feature]), unit: 'micro' },
    { scope: 'global-day', key: `g:d:${day}`, limit: micro(limits.globalDailyUsd), unit: 'micro' },
    { scope: 'global-month', key: `g:m:${month}`, limit: micro(limits.globalMonthlyUsd), unit: 'micro' },
    { scope: 'user-runs', key: `u:${userId}:r:${day}`, limit: limits.userDailyRuns, unit: 'runs' },
  ];
}

interface Held {
  keys: { key: string; amount: number; unit: 'micro' | 'runs' }[];
  /** Parte de coste (sin la de ejecuciones) que se concilia al final. */
  micro: number;
}

export class MemoryBudgetLedger implements BudgetLedger {
  private used = new Map<string, number>();
  private held = new Map<string, Held>();
  private next = 0;

  async reserve(input: ReserveInput): Promise<ReserveResult> {
    const scopes = scopesFor(input);
    for (const row of scopes) {
      const amount = row.unit === 'runs' ? 1 : input.amount;
      if ((this.used.get(row.key) ?? 0) + amount > row.limit) return { ok: false, scope: row.scope };
    }
    const keys = scopes.map((row) => ({ key: row.key, amount: row.unit === 'runs' ? 1 : input.amount, unit: row.unit }));
    for (const row of keys) this.used.set(row.key, (this.used.get(row.key) ?? 0) + row.amount);
    this.next += 1;
    const id = `r${this.next}`;
    this.held.set(id, { keys, micro: input.amount });
    return { ok: true, id };
  }

  async settle(id: string, actualMicro: number): Promise<void> {
    const held = this.held.get(id);
    if (!held) return;
    this.held.delete(id);
    const delta = Math.max(0, Math.ceil(actualMicro)) - held.micro;
    for (const row of held.keys) {
      if (row.unit === 'runs') continue; // la ejecución cuenta igual, cueste lo que cueste
      this.used.set(row.key, Math.max(0, (this.used.get(row.key) ?? 0) + delta));
    }
  }

  async release(id: string): Promise<void> {
    const held = this.held.get(id);
    if (!held) return;
    this.held.delete(id);
    // La ejecución se devuelve también: no llegó a hacerse.
    for (const row of held.keys) this.used.set(row.key, Math.max(0, (this.used.get(row.key) ?? 0) - row.amount));
  }

  private uncertain = new Map<string, Held & { reason: string }>();

  async hold(id: string, reason: string): Promise<void> {
    const held = this.held.get(id);
    if (!held) return;
    this.held.delete(id);
    this.uncertain.set(id, { ...held, reason });
  }

  async reconcile(id: string, actualMicro: number): Promise<boolean> {
    const held = this.uncertain.get(id);
    if (!held) return false;
    this.uncertain.delete(id);
    const delta = Math.max(0, Math.ceil(actualMicro)) - held.micro;
    for (const row of held.keys) {
      if (row.unit === 'runs') continue;
      this.used.set(row.key, Math.max(0, (this.used.get(row.key) ?? 0) + delta));
    }
    return true;
  }

  /** Solo pruebas: reservas inciertas. */
  uncertainIds() {
    return [...this.uncertain.keys()];
  }

  async usage(userId: string, day: string, month: string) {
    return { day: this.used.get(`u:${userId}:d:${day}`) ?? 0, month: this.used.get(`u:${userId}:m:${month}`) ?? 0, runs: this.used.get(`u:${userId}:r:${day}`) ?? 0 };
  }

  /** Solo pruebas: valor de un contador. */
  peek(key: string) {
    return this.used.get(key) ?? 0;
  }

  /** Solo pruebas: reservas abiertas. */
  open() {
    return this.held.size;
  }
}

/** Semáforo de ejecuciones concurrentes por usuario y global (en proceso). */
export class Concurrency {
  private perUser = new Map<string, number>();
  private global = 0;

  acquire(userId: string, limits: AiLimits): boolean {
    const mine = this.perUser.get(userId) ?? 0;
    if (mine >= limits.concurrentPerUser || this.global >= limits.concurrentGlobal) return false;
    this.perUser.set(userId, mine + 1);
    this.global += 1;
    return true;
  }

  release(userId: string) {
    const mine = this.perUser.get(userId) ?? 0;
    if (mine <= 1) this.perUser.delete(userId);
    else this.perUser.set(userId, mine - 1);
    this.global = Math.max(0, this.global - 1);
  }

  active(userId?: string) {
    return userId ? this.perUser.get(userId) ?? 0 : this.global;
  }
}
