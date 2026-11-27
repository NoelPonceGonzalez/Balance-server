/**
 * Seguimiento de activos para los avisos (contrato protegido, 2026-11-27).
 *
 * Tres mecanismos separados:
 *  A. Cartera: todo activo con posición viva (cantidad > 0, enlazado a una cotización, en una cuenta no
 *     archivada) se sigue solo. Varias posiciones o carteras del mismo activo cuentan una vez.
 *  B. Estrella: seguimiento voluntario (`Follow`), independiente de compras y ventas.
 *  C. Avisos personalizados (`Alert` con precio por encima/por debajo): se evalúan por su cuenta y no
 *     activan los avisos generales del activo.
 *
 * Regla de elegibilidad: un aviso GENERAL sobre la evolución de un activo (sube/baja un %) solo puede ir a
 * quien lo tiene en cartera o lo sigue con estrella. Consultar, buscar o abrir un activo no es seguirlo.
 * No afecta a recordatorios de planes, gastos compartidos ni otros avisos que no son de cotizaciones.
 *
 * Todo es puro (sin base de datos) para poder probarlo con datos sintéticos.
 */

export type FollowReason = 'held' | 'starred';

export interface PositionRow {
  userId: string;
  accountId: string;
  quoteKey: string | null | undefined;
  quantity: number;
  assetClass: string;
  name: string;
  followMarket?: boolean | null;
}

export interface FollowRow {
  userId: string;
  quoteKey: string;
}

export interface Followed {
  quoteKey: string;
  reason: FollowReason;
  /** También tiene estrella (aunque la razón principal sea la cartera). */
  starred: boolean;
  name: string;
  assetClass: string;
}

/** Clases de activo que tienen avisos de cotización. */
export const QUOTE_CLASSES = new Set(['crypto', 'stock', 'etf']);

/** Clase de un activo seguido con estrella, por su fuente de cotización. */
export function classOfKey(quoteKey: string): string {
  return quoteKey.startsWith('coingecko:') ? 'crypto' : 'stock';
}

/** ¿Esta posición sigue el activo automáticamente? */
export function isLivePosition(row: PositionRow, archivedAccounts: ReadonlySet<string>): boolean {
  return Boolean(row.quoteKey)
    && row.quantity > 1e-12
    && row.followMarket !== false
    && QUOTE_CLASSES.has(row.assetClass)
    && !archivedAccounts.has(String(row.accountId));
}

/**
 * Lo que sigue cada usuario: posiciones vivas + estrellas, una entrada por activo (`quoteKey`).
 * Si un activo está en cartera y con estrella, cuenta como cartera (y se marca `starred`).
 */
export function followBook(
  positions: Iterable<PositionRow>,
  archivedAccounts: ReadonlySet<string>,
  follows: Iterable<FollowRow>,
): Map<string, Map<string, Followed>> {
  const book = new Map<string, Map<string, Followed>>();
  const of = (userId: string) => {
    let mine = book.get(userId);
    if (!mine) {
      mine = new Map();
      book.set(userId, mine);
    }
    return mine;
  };
  for (const row of positions) {
    if (!isLivePosition(row, archivedAccounts)) continue;
    const key = row.quoteKey as string;
    const mine = of(String(row.userId));
    if (!mine.has(key)) mine.set(key, { quoteKey: key, reason: 'held', starred: false, name: row.name, assetClass: row.assetClass });
  }
  for (const row of follows) {
    if (!row.quoteKey) continue;
    const mine = of(String(row.userId));
    const current = mine.get(row.quoteKey);
    if (current) current.starred = true;
    else mine.set(row.quoteKey, { quoteKey: row.quoteKey, reason: 'starred', starred: true, name: '', assetClass: classOfKey(row.quoteKey) });
  }
  return book;
}

/** Regla de elegibilidad para avisos generales de evolución de un activo. */
export function mayTellMove(book: Map<string, Map<string, Followed>>, userId: string, quoteKey: string): boolean {
  return Boolean(book.get(String(userId))?.has(quoteKey));
}

export interface MoveQuote {
  name: string;
  priceEur: number | null;
  changePct: number | null;
  fetchedAt: Date | string;
  error?: string | null;
  image?: string | null;
}

export interface MoveNotice {
  userId: string;
  key: string;
  title: string;
  body: string;
  direction: 'up' | 'down';
  changePct: number;
  priceEur: number | null;
  image: string | null;
}

/**
 * Avisos de «se mueve mucho» para cada usuario y lo que sigue. Mismos umbrales y límites que antes
 * (`worth`, 4 por usuario y pasada), una sola clave por usuario, activo, día y sentido: aunque el activo
 * esté en varias carteras y con estrella, sale un único aviso. `covered` son los pares usuario|activo cuyo
 * aviso de porcentaje propio ya cubre este movimiento.
 */
export function planMoves(input: {
  book: Map<string, Map<string, Followed>>;
  quotes: Map<string, MoveQuote>;
  covered: (userId: string, quoteKey: string, changePct: number) => boolean;
  todayOf: (userId: string) => string;
  worth: (assetClass: string, changePct: number | null) => 'up' | 'down' | null;
  now: number;
  freshMs: number;
  money: (value: number | null) => string;
  signedPct: (value: number) => string;
  perUser?: number;
}): MoveNotice[] {
  const out: MoveNotice[] = [];
  const cap = input.perUser ?? 4;
  for (const [userId, mine] of input.book) {
    let sent = 0;
    for (const item of mine.values()) {
      if (sent >= cap) break;
      const quote = input.quotes.get(item.quoteKey);
      if (!quote || quote.error || quote.priceEur == null) continue;
      if (input.now - new Date(quote.fetchedAt).getTime() > input.freshMs) continue;
      const change = quote.changePct ?? null;
      const direction = input.worth(item.assetClass, change);
      if (!direction || change == null) continue;
      if (input.covered(userId, item.quoteKey, change)) continue;
      const name = item.name || quote.name || 'Un activo';
      const verb = direction === 'up' ? 'sube' : 'baja';
      out.push({
        userId,
        key: `move:${item.quoteKey}:${input.todayOf(userId)}:${direction}`,
        title: `${name} ${verb} un ${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 }).format(Math.abs(change))} %`,
        body: `${item.reason === 'held' ? 'Lo tienes' : 'Lo sigues'}. En 24 h va ${input.signedPct(change)}. Ahora está en ${input.money(quote.priceEur)}.`,
        direction,
        changePct: change,
        priceEur: quote.priceEur,
        image: quote.image || null,
      });
      sent += 1;
    }
  }
  return out;
}

/**
 * D050 (corregida 2026-11-27): ¿puede avisar este aviso de porcentaje («se mueve más de un X %»)?
 *  - Configurado a mano por el usuario (`pctSetByUser`): sí, siempre, como los avisos de precio.
 *  - Creado solo o antiguo sin origen fiable: solo si el activo está en cartera o con estrella. Así no se
 *    reactivan en bloque avisos huérfanos antiguos (migrarlos requiere autorización).
 */
export function bandAllowed(alert: { pctSetByUser?: Date | string | null }, followed: boolean): boolean {
  return Boolean(alert.pctSetByUser) || followed;
}

/** Un aviso personalizado de precio (por encima / por debajo) es independiente del seguimiento. */
export function hasPriceRule(alert: { above?: number | null; below?: number | null }): boolean {
  return alert.above != null || alert.below != null;
}
