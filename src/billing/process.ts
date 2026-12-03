/**
 * MACROFASE 08 (F.4/F.5) — Procesamiento de eventos de cobro: idempotente, transaccional y tolerante al desorden.
 *
 *   1. El evento ya llega verificado (firma, frescura, forma) por el adaptador del proveedor.
 *   2. Dentro de UNA transacción: se registra el evento por (proveedor, id) con índice único, se lee la suscripción,
 *      se aplica la transición pura y se guarda. Si algo falla, no queda nada a medias: ni el evento registrado ni
 *      la suscripción cambiada, y el proveedor lo reintenta.
 *   3. El mismo evento recibido dos veces devuelve «duplicado» sin tocar nada (no hay acceso doble).
 *   4. Un evento atrasado se registra como ignorado y no quita acceso (ver subscription.ts).
 *   5. Factura de Balance ≠ libro del usuario (F.6): aquí no se escribe ningún movimiento financiero.
 */
import { applyEvent, EMPTY_SUBSCRIPTION, type BillingEvent, type SubscriptionState } from '../commerce/subscription.js';

export interface StoredEvent {
  provider: string;
  eventId: string;
  userId: string;
  type: string;
  occurredAt: string;
  receivedAt: string;
  result: 'applied' | 'ignored';
  reason: string;
}

export interface InvoiceRow {
  userId: string;
  provider: string;
  providerRef: string;
  eventId: string;
  kind: 'charge' | 'refund';
  amountCents: number;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  at: string;
  test: boolean;
}

export class DuplicateEvent extends Error {}

export interface BillingTx {
  hasEvent(provider: string, eventId: string): Promise<boolean>;
  /** Debe fallar con DuplicateEvent si ya existe (índice único). */
  insertEvent(event: StoredEvent): Promise<void>;
  userExists(userId: string): Promise<boolean>;
  loadSubscription(userId: string): Promise<SubscriptionState | null>;
  saveSubscription(userId: string, state: SubscriptionState): Promise<void>;
  addInvoice(row: InvoiceRow): Promise<void>;
}

export interface BillingStore {
  /** Ejecuta `work` de forma atómica: o se guarda todo, o nada. */
  transaction<T>(work: (tx: BillingTx) => Promise<T>): Promise<T>;
}

export type ProcessOutcome = { outcome: 'applied' | 'ignored' | 'duplicate'; reason: string; state: SubscriptionState | null };

export async function processEvent(store: BillingStore, event: BillingEvent, now: Date, test: boolean): Promise<ProcessOutcome> {
  try {
    return await store.transaction(async (tx) => {
      if (await tx.hasEvent(event.provider, event.id)) return { outcome: 'duplicate', reason: 'ya procesado', state: null } as ProcessOutcome;
      const known = event.userId && (await tx.userExists(event.userId));
      if (!known) {
        await tx.insertEvent(stored(event, now, 'ignored', 'usuario desconocido'));
        return { outcome: 'ignored', reason: 'usuario desconocido', state: null } as ProcessOutcome;
      }
      const current = (await tx.loadSubscription(event.userId)) ?? { ...EMPTY_SUBSCRIPTION };
      const result = applyEvent(current, event);
      await tx.insertEvent(stored(event, now, result.applied ? 'applied' : 'ignored', result.reason));
      if (result.applied) {
        await tx.saveSubscription(event.userId, result.state);
        const charge = (event.type === 'checkout.completed' || event.type === 'subscription.renewed') && (event.amountCents ?? 0) > 0;
        const refund = event.type === 'charge.refunded' && (event.amountCents ?? 0) > 0;
        if (charge || refund) {
          await tx.addInvoice({
            userId: event.userId, provider: event.provider, providerRef: event.providerRef, eventId: event.id, kind: refund ? 'refund' : 'charge',
            amountCents: event.amountCents ?? 0, currency: event.currency ?? 'EUR', periodStart: event.periodStart ?? null, periodEnd: event.periodEnd ?? null,
            at: event.occurredAt, test,
          });
        }
      }
      return { outcome: result.applied ? 'applied' : 'ignored', reason: result.reason, state: result.applied ? result.state : current } as ProcessOutcome;
    });
  } catch (error) {
    // Dos entregas simultáneas del mismo evento: una gana; la otra ve el índice único y se trata como duplicada.
    if (error instanceof DuplicateEvent) return { outcome: 'duplicate', reason: 'ya procesado', state: null };
    throw error;
  }
}

function stored(event: BillingEvent, now: Date, result: StoredEvent['result'], reason: string): StoredEvent {
  return { provider: event.provider, eventId: event.id, userId: event.userId, type: event.type, occurredAt: event.occurredAt, receivedAt: now.toISOString(), result, reason };
}

/**
 * Almacén en memoria con semántica transaccional (copia y restaura). Para pruebas y para el banco: el de MongoDB
 * (store-mongo.ts) da las mismas garantías con una transacción real.
 */
export class MemoryBillingStore implements BillingStore {
  events = new Map<string, StoredEvent>();
  subs = new Map<string, SubscriptionState>();
  invoices: InvoiceRow[] = [];
  users = new Set<string>();
  /** Para simular un fallo a mitad de la transacción (p. ej. caída al guardar). */
  failOn: 'saveSubscription' | 'insertEvent' | 'addInvoice' | null = null;

  /** Transacciones en serie (aislamiento): una segunda entrega espera a la primera, como con bloqueo en la base. */
  private queue: Promise<unknown> = Promise.resolve();

  transaction<T>(work: (tx: BillingTx) => Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.run(work));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async run<T>(work: (tx: BillingTx) => Promise<T>): Promise<T> {
    const snapshot = { events: new Map(this.events), subs: new Map([...this.subs].map(([k, v]) => [k, { ...v }])), invoices: [...this.invoices] };
    const fail = (step: string) => {
      if (this.failOn === step) {
        this.failOn = null;
        throw new Error(`fallo simulado en ${step}`);
      }
    };
    const tx: BillingTx = {
      hasEvent: async (provider, id) => this.events.has(`${provider}:${id}`),
      insertEvent: async (event) => {
        fail('insertEvent');
        const key = `${event.provider}:${event.eventId}`;
        if (this.events.has(key)) throw new DuplicateEvent();
        this.events.set(key, event);
      },
      userExists: async (userId) => this.users.has(userId),
      loadSubscription: async (userId) => (this.subs.has(userId) ? { ...this.subs.get(userId)! } : null),
      saveSubscription: async (userId, state) => {
        fail('saveSubscription');
        this.subs.set(userId, { ...state });
      },
      addInvoice: async (row) => {
        fail('addInvoice');
        this.invoices.push(row);
      },
    };
    try {
      return await work(tx);
    } catch (error) {
      this.events = snapshot.events;
      this.subs = snapshot.subs;
      this.invoices = snapshot.invoices;
      throw error;
    }
  }
}
