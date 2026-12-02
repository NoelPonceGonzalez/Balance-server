/**
 * MACROFASE 04 (A.7) — Cortacircuitos por proveedor. Tras `threshold` fallos seguidos (de los que son del proveedor:
 * caídas, 5xx, tiempos agotados) se deja de llamar durante `coolMs`; luego se permite una prueba. Evita cobrar
 * reintentos en cascada y responde rápido mientras el proveedor está caído.
 */
export class Breaker {
  private failures = 0;
  private openedAt: number | null = null;
  private trial = false;
  threshold: number;
  coolMs: number;
  constructor(threshold = 5, coolMs = 30_000) {
    this.threshold = threshold;
    this.coolMs = coolMs;
  }

  /** ¿Se puede llamar ahora? En semiabierto, solo una prueba a la vez. */
  allow(now = Date.now()): boolean {
    if (this.openedAt == null) return true;
    if (now - this.openedAt < this.coolMs) return false;
    if (this.trial) return false;
    this.trial = true;
    return true;
  }

  state(now = Date.now()): 'closed' | 'open' | 'half-open' {
    if (this.openedAt == null) return 'closed';
    return now - this.openedAt < this.coolMs ? 'open' : 'half-open';
  }

  success() {
    this.failures = 0;
    this.openedAt = null;
    this.trial = false;
  }

  failure(now = Date.now()) {
    this.failures += 1;
    this.trial = false;
    if (this.failures >= this.threshold || this.openedAt != null) this.openedAt = now;
  }
}
