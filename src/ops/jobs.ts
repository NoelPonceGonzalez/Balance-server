/**
 * MACROFASE 06 (G): coordinación de procesos periódicos.
 *
 * - Registro de cada proceso (última ejecución, duración, resultado, ejecuciones solapadas evitadas). Lo leen la
 *   observabilidad y las alertas operativas para detectar procesos bloqueados o que fallan.
 * - Sin solapes: si una vuelta sigue en marcha cuando toca la siguiente, la siguiente se salta (no se apilan).
 * - Prioridad: los procesos de prioridad baja (IA, automatización, resúmenes) esperan a que terminen los de
 *   prioridad alta (mercado y avisos tradicionales) antes de empezar; nunca al revés. Los tradicionales no esperan.
 * - Varias instancias (JOBS_COORDINATION=on): un lease en MongoDB por proceso; solo la instancia que lo tiene
 *   ejecuta la vuelta. Desactivado por defecto: con una sola instancia, nada cambia.
 */
export type JobPriority = 'high' | 'low';
export type JobState = {
  name: string;
  priority: JobPriority;
  intervalMs: number;
  running: boolean;
  runs: number;
  failures: number;
  skippedOverlap: number;
  skippedLease: number;
  lastStartAt: number | null;
  lastEndAt: number | null;
  lastDurationMs: number | null;
  lastOk: boolean | null;
  lastErrorCode: string | null;
};

export interface LeaseStore {
  acquire(job: string, holder: string, ttlMs: number, now: number): Promise<boolean>;
  release(job: string, holder: string): Promise<void>;
}

const jobs = new Map<string, JobState>();
let leaseStore: LeaseStore | null = null;
let jobLog: ((entry: { job: string; outcome: 'failed'; code: string }) => void) | null = (entry) =>
  console.error(`proceso ${entry.job}: fallo (${entry.code})`);
let holderId = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

export function useLeaseStore(store: LeaseStore | null, holder?: string): void {
  leaseStore = store;
  if (holder) holderId = holder;
}

/** Observabilidad: sustituye el registro de fallos (por defecto, una línea sin datos en la consola). */
export function onJobFailure(listener: typeof jobLog): void {
  jobLog = listener;
}

export function jobStates(): JobState[] {
  return [...jobs.values()].map((job) => ({ ...job }));
}

export function resetJobs(): void {
  jobs.clear();
}

function stateOf(name: string, priority: JobPriority, intervalMs: number): JobState {
  let state = jobs.get(name);
  if (!state) {
    state = { name, priority, intervalMs, running: false, runs: 0, failures: 0, skippedOverlap: 0, skippedLease: 0, lastStartAt: null, lastEndAt: null, lastDurationMs: null, lastOk: null, lastErrorCode: null };
    jobs.set(name, state);
  }
  return state;
}

function highRunning(): boolean {
  for (const job of jobs.values()) if (job.priority === 'high' && job.running) return true;
  return false;
}

/** Código corto del error (nunca el mensaje completo: puede llevar datos). */
export function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { code?: unknown; name?: unknown };
    if (typeof e.code === 'string' || typeof e.code === 'number') return String(e.code).slice(0, 40);
    if (typeof e.name === 'string') return e.name.slice(0, 40);
  }
  return 'Error';
}

export type RunOptions = {
  priority?: JobPriority;
  intervalMs?: number;
  /** Espera máxima a que terminen los procesos de prioridad alta (solo prioridad baja). */
  yieldMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Ejecuta una vuelta de un proceso periódico con registro, sin solapes, con prioridad y (si está activado) con lease.
 * Devuelve 'ran' | 'overlap' | 'lease' | 'failed'. Nunca lanza: un fallo se registra y la siguiente vuelta lo reintenta.
 */
export async function runJob(name: string, fn: () => Promise<unknown>, options: RunOptions = {}): Promise<'ran' | 'overlap' | 'lease' | 'failed'> {
  const priority = options.priority ?? 'high';
  const intervalMs = options.intervalMs ?? 60_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const state = stateOf(name, priority, intervalMs);
  if (state.running) {
    state.skippedOverlap += 1;
    return 'overlap';
  }
  state.running = true;
  try {
    if (priority === 'low') {
      const until = now() + (options.yieldMs ?? 60_000);
      while (highRunning() && now() < until) await sleep(500);
    }
    if (leaseStore) {
      // Lease algo más largo que el intervalo: si la instancia que lo tiene cae, otra lo toma en la siguiente vuelta.
      const ok = await leaseStore.acquire(name, holderId, Math.max(intervalMs * 2, 60_000), now()).catch(() => false);
      if (!ok) {
        state.skippedLease += 1;
        return 'lease';
      }
    }
    state.lastStartAt = now();
    try {
      await fn();
      state.lastOk = true;
      state.lastErrorCode = null;
      return 'ran';
    } catch (error) {
      state.failures += 1;
      state.lastOk = false;
      state.lastErrorCode = errorCode(error);
      jobLog?.({ job: name, outcome: 'failed', code: state.lastErrorCode });
      return 'failed';
    } finally {
      state.runs += 1;
      state.lastEndAt = now();
      state.lastDurationMs = state.lastEndAt - (state.lastStartAt ?? state.lastEndAt);
    }
  } finally {
    state.running = false;
  }
}

/** Un proceso está atascado si lleva en marcha más de 3 intervalos o no ha empezado en más de 3 intervalos. */
export function stuckJobs(states: JobState[], now: number): string[] {
  return states
    .filter((job) => (job.running && job.lastStartAt !== null && now - job.lastStartAt > job.intervalMs * 3) || (job.lastStartAt !== null && !job.running && now - job.lastStartAt > job.intervalMs * 3 + 60_000))
    .map((job) => job.name);
}
