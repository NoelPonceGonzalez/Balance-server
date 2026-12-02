import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { followBook, mayTellMove, planMoves, hasPriceRule, type FollowRow, type MoveQuote, type PositionRow } from './follow.ts';
import { moveWorthTelling } from './events.ts';

// Datos sintéticos. Claves de cotización reales del sistema: `fuente:id`.
const BTC = 'coingecko:bitcoin';
const ETH = 'coingecko:ethereum';
const SAP = 'yahoo:SAP.DE';
const AAPL = 'yahoo:AAPL';
const TSLA = 'yahoo:TSLA';
const NOW = Date.parse('2026-11-27T10:00:00Z');

function pos(userId: string, quoteKey: string, quantity: number, extra: Partial<PositionRow> = {}): PositionRow {
  const assetClass = quoteKey.startsWith('coingecko:') ? 'crypto' : 'stock';
  return { userId, accountId: `${userId}-cuenta`, quoteKey, quantity, assetClass, name: quoteKey.split(':')[1], ...extra };
}
function quote(changePct: number, name = 'Activo'): MoveQuote {
  return { name, priceEur: 100, changePct, fetchedAt: new Date(NOW - 60_000), error: null, image: null };
}
const quotes = new Map<string, MoveQuote>([
  [BTC, quote(6.2, 'Bitcoin')],
  [ETH, quote(-5.5, 'Ethereum')],
  [SAP, quote(4.8, 'SAP')],
  [AAPL, quote(4.1, 'Apple')],
  [TSLA, quote(7.0, 'Tesla')],
]);

/** Emisor simulado: nunca envía nada real, solo apunta qué saldría y a quién. */
function emitter() {
  const sent: { userId: string; key: string; title: string }[] = [];
  return { sent, send: (userId: string, key: string, title: string) => sent.push({ userId, key, title }) };
}

/**
 * Una pasada simulada con las mismas piezas que usan los servicios:
 *  - avisos generales de movimiento (asset-events → planMoves) solo para lo que se sigue;
 *  - aviso de porcentaje propio (checkAlerts) solo si el activo se sigue (`mayTellMove`);
 *  - avisos de precio (checkAlerts, encima/debajo) independientes;
 *  - recordatorios de planes (plan-reminders) sin relación con el seguimiento.
 */
function cycle(state: {
  positions: PositionRow[];
  archived?: string[];
  follows?: FollowRow[];
  alerts?: { userId: string; quoteKey: string; thresholdPct: number; above?: number | null; below?: number | null }[];
  reminders?: { userId: string; key: string }[];
}) {
  const out = emitter();
  const book = followBook(state.positions, new Set(state.archived || []), state.follows || []);
  const bands = new Map<string, number>();
  for (const alert of state.alerts || []) if (alert.thresholdPct > 0) bands.set(`${alert.userId}|${alert.quoteKey}`, alert.thresholdPct);
  // checkAlerts: banda (solo si se sigue) y precio (siempre).
  for (const alert of state.alerts || []) {
    const q = quotes.get(alert.quoteKey);
    if (!q || q.changePct == null || q.priceEur == null) continue;
    if (alert.thresholdPct > 0 && Math.abs(q.changePct) >= alert.thresholdPct && mayTellMove(book, alert.userId, alert.quoteKey)) {
      out.send(alert.userId, `band:${alert.quoteKey}`, `Cotización de ${q.name} sube`);
    }
    if (hasPriceRule(alert) && alert.above != null && q.priceEur > alert.above) out.send(alert.userId, `above:${alert.quoteKey}`, `${q.name} ha pasado de ${alert.above}`);
  }
  // asset-events: avisos generales.
  for (const notice of planMoves({
    book,
    quotes,
    covered: (userId, key, change) => (bands.get(`${userId}|${key}`) ?? Infinity) <= Math.abs(change),
    todayOf: () => '2026-11-27',
    worth: moveWorthTelling,
    now: NOW,
    freshMs: 6 * 3_600_000,
    money: (value) => `${value} €`,
    signedPct: (value) => `${value} %`,
  })) out.send(notice.userId, notice.key, notice.title);
  // plan-reminders: no pasan por el seguimiento.
  for (const reminder of state.reminders || []) out.send(reminder.userId, reminder.key, 'Recordatorio de plan');
  return out.sent;
}
const about = (sent: { userId: string; key: string }[], userId: string, key: string) => sent.filter((row) => row.userId === userId && row.key.includes(key));

describe('reproducción del caso SAP con la lógica anterior', () => {
  // Copia literal de los criterios de selección anteriores (services/asset-events.ts `books()` y
  // services/market.ts `checkAlerts()`), para dejar constancia de por qué llegaba SAP.
  const legacyMoves = (positions: PositionRow[]) => positions.filter((row) => row.quantity > 0 && row.quoteKey && ['crypto', 'stock', 'etf'].includes(row.assetClass));
  const legacyBand = (alerts: { watching: boolean; thresholdPct: number }[]) => alerts.filter((alert) => alert.watching && alert.thresholdPct > 0);

  it('antes: una posición de SAP en una cuenta archivada (no visible en Mercado) generaba avisos', () => {
    const positions = [pos('ana', SAP, 3, { accountId: 'vieja' })];
    assert.equal(legacyMoves(positions).length, 1);
    assert.equal(about(cycle({ positions, archived: ['vieja'] }), 'ana', SAP).length, 0);
  });

  it('antes: un aviso de porcentaje que sobrevive a la venta o al cambio de enlace seguía avisando de SAP', () => {
    const alerts = [{ userId: 'ana', quoteKey: SAP, thresholdPct: 3, watching: true }];
    assert.equal(legacyBand(alerts).length, 1);
    assert.equal(about(cycle({ positions: [], alerts }), 'ana', SAP).length, 0);
  });

  it('antes: una posición desenlazada a mano (followMarket=false) con clave antigua también contaba', () => {
    const positions = [pos('ana', SAP, 3, { followMarket: false })];
    assert.equal(legacyMoves(positions).length, 1);
    assert.equal(about(cycle({ positions }), 'ana', SAP).length, 0);
  });
});

describe('seguimiento y avisos (contrato protegido)', () => {
  it('un usuario sin SAP no recibe avisos de SAP', () => {
    const sent = cycle({ positions: [pos('ana', BTC, 0.1)] });
    assert.equal(about(sent, 'ana', SAP).length, 0);
    assert.equal(about(sent, 'ana', BTC).length, 1);
  });

  it('comprar un activo activa el seguimiento automático', () => {
    assert.equal(about(cycle({ positions: [] }), 'ana', BTC).length, 0);
    assert.equal(about(cycle({ positions: [pos('ana', BTC, 0.05)] }), 'ana', BTC).length, 1);
  });

  it('una venta parcial mantiene el seguimiento', () => {
    assert.equal(about(cycle({ positions: [pos('ana', BTC, 0.0001)] }), 'ana', BTC).length, 1);
  });

  it('vender todo termina el seguimiento automático', () => {
    assert.equal(about(cycle({ positions: [pos('ana', BTC, 0)] }), 'ana', BTC).length, 0);
  });

  it('la estrella sigue un activo sin tenerlo', () => {
    const sent = cycle({ positions: [], follows: [{ userId: 'ana', quoteKey: SAP }] });
    assert.equal(about(sent, 'ana', SAP).length, 1);
    assert.match(sent[0].title, /SAP sube/);
  });

  it('quitar la estrella sin posición deja de avisar; con posición, sigue la cartera', () => {
    assert.equal(about(cycle({ positions: [], follows: [] }), 'ana', SAP).length, 0);
    assert.equal(about(cycle({ positions: [pos('ana', SAP, 2)], follows: [] }), 'ana', SAP).length, 1);
  });

  it('la estrella se mantiene aunque venda todo', () => {
    const sent = cycle({ positions: [pos('ana', SAP, 0)], follows: [{ userId: 'ana', quoteKey: SAP }] });
    assert.equal(about(sent, 'ana', SAP).length, 1);
  });

  it('el mismo activo en varias carteras avisa una sola vez', () => {
    const positions = [pos('ana', BTC, 0.1, { accountId: 'binance' }), pos('ana', BTC, 0.2, { accountId: 'ledger' }), pos('ana', BTC, 0.3, { accountId: 'ledger' })];
    assert.equal(about(cycle({ positions }), 'ana', BTC).length, 1);
  });

  it('en cartera y con estrella: un solo aviso, como cartera', () => {
    const sent = cycle({ positions: [pos('ana', BTC, 0.1)], follows: [{ userId: 'ana', quoteKey: BTC }] });
    assert.equal(about(sent, 'ana', BTC).length, 1);
    const book = followBook([pos('ana', BTC, 0.1)], new Set(), [{ userId: 'ana', quoteKey: BTC }]);
    assert.deepEqual([book.get('ana')?.get(BTC)?.reason, book.get('ana')?.get(BTC)?.starred], ['held', true]);
  });

  it('un aviso de precio sin seguimiento avisa de su condición y no activa los generales', () => {
    const sent = cycle({ positions: [], alerts: [{ userId: 'ana', quoteKey: TSLA, thresholdPct: 0, above: 90 }] });
    assert.deepEqual(about(sent, 'ana', TSLA).map((row) => row.key), [`above:${TSLA}`]);
  });

  it('aviso de porcentaje propio + cartera: no se duplica con el aviso general', () => {
    const sent = cycle({ positions: [pos('ana', BTC, 0.1)], alerts: [{ userId: 'ana', quoteKey: BTC, thresholdPct: 3 }] });
    assert.equal(about(sent, 'ana', BTC).length, 1);
  });

  it('usuarios A y B: cada uno recibe solo lo suyo', () => {
    const sent = cycle({
      positions: [pos('a', BTC, 0.1), pos('a', ETH, 1), pos('b', AAPL, 10)],
      follows: [{ userId: 'a', quoteKey: SAP }],
      alerts: [{ userId: 'a', quoteKey: TSLA, thresholdPct: 0, above: 90 }],
    });
    const keysOf = (userId: string) => [...new Set(sent.filter((row) => row.userId === userId).map((row) => row.key.split(':').slice(1, 3).join(':')))].sort();
    assert.deepEqual(keysOf('a'), [BTC, ETH, SAP, TSLA].sort());
    assert.deepEqual(keysOf('b'), [AAPL]);
  });

  it('las listas de seguimiento no se comparten entre usuarios', () => {
    const book = followBook([pos('a', BTC, 1)], new Set(), [{ userId: 'b', quoteKey: SAP }]);
    assert.equal(mayTellMove(book, 'b', BTC), false);
    assert.equal(mayTellMove(book, 'a', SAP), false);
  });

  it('los recordatorios de planes no dependen del seguimiento', () => {
    const sent = cycle({ positions: [], reminders: [{ userId: 'ana', key: 'plan:ahorro:2026-11' }] });
    assert.deepEqual(sent.map((row) => row.key), ['plan:ahorro:2026-11']);
  });

  it('máximo 4 avisos generales por usuario y pasada, como antes', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => `yahoo:${id.toUpperCase()}`);
    for (const key of many) quotes.set(key, quote(9, key));
    const sent = cycle({ positions: many.map((key) => pos('ana', key, 1)) });
    assert.equal(sent.length, 4);
    for (const key of many) quotes.delete(key);
  });
});

describe('coste del cálculo', () => {
  it('10 000 usuarios × 20 posiciones + estrellas en menos de 250 ms', () => {
    const build = (users: number) => {
      const positions: PositionRow[] = [];
      const follows: FollowRow[] = [];
      for (let u = 0; u < users; u += 1) {
        for (let h = 0; h < 20; h += 1) positions.push(pos(`u${u}`, `yahoo:T${(u * 7 + h) % 500}`, 1, { accountId: `acc${u % 3}` }));
        follows.push({ userId: `u${u}`, quoteKey: SAP });
      }
      return { positions, follows };
    };
    const measure = (users: number) => {
      const { positions, follows } = build(users);
      const runs: number[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const t0 = performance.now();
        const book = followBook(positions, new Set(['acc2']), follows);
        let allowed = 0;
        for (let u = 0; u < users; u += 1) if (mayTellMove(book, `u${u}`, SAP)) allowed += 1;
        runs.push(performance.now() - t0);
        assert.equal(allowed, users);
      }
      const sorted = [...runs].sort((a, b) => a - b);
      return { best: sorted[0], median: sorted[2], runs };
    };
    // B022 (3.J) y revisión de cierre: el mejor de 5 pasadas mide el coste del cálculo sin el ruido de la máquina; para
    // que no esconda una regresión se exige además (1) la mediana dentro de 2× el límite y (2) crecimiento lineal: con
    // 4 veces más usuarios no puede tardar más de 8 veces (cuadrático tardaría ~16).
    const quarter = measure(2_500);
    const full = measure(10_000);
    console.log(`followBook 200 000 posiciones + 10 000 estrellas: mejor ${full.best.toFixed(1)} ms, mediana ${full.median.toFixed(1)} ms (pasadas: ${full.runs.map((r) => r.toFixed(0)).join(', ')}); con 2 500 usuarios: ${quarter.best.toFixed(1)} ms`);
    assert.ok(full.best < 250, `mejor ${full.best} ms`);
    assert.ok(full.median < 500, `mediana ${full.median} ms`);
    assert.ok(full.best / Math.max(quarter.best, 1) < 8, `crece más que lineal: ${quarter.best} → ${full.best} ms`);
  });
});
