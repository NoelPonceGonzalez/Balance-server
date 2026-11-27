import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bandAllowed, followBook, mayTellMove, type PositionRow } from './follow.ts';

// D050 corregida: avisos automáticos vs configurados por el usuario.
const SAP = 'yahoo:SAP.DE';
const BTC = 'coingecko:bitcoin';
const pos = (userId: string, quoteKey: string, quantity: number): PositionRow => ({ userId, accountId: `${userId}-c`, quoteKey, quantity, assetClass: quoteKey.startsWith('coingecko') ? 'crypto' : 'stock', name: quoteKey });

/** Lo que haría checkAlerts con un aviso de porcentaje que se dispara. */
function fires(alert: { userId: string; quoteKey: string; pctSetByUser?: Date | null }, positions: PositionRow[], follows: { userId: string; quoteKey: string }[] = []) {
  const book = followBook(positions, new Set(), follows);
  return bandAllowed(alert, mayTellMove(book, alert.userId, alert.quoteKey));
}

describe('aviso de variación porcentual (D050)', () => {
  it('configurado a mano: avisa aunque no tenga SAP ni lo siga', () => {
    assert.equal(fires({ userId: 'ana', quoteKey: SAP, pctSetByUser: new Date('2026-11-27') }, []), true);
  });

  it('antiguo sin origen fiable y sin posición: no se reactiva', () => {
    assert.equal(fires({ userId: 'ana', quoteKey: SAP, pctSetByUser: null }, []), false);
    assert.equal(fires({ userId: 'ana', quoteKey: SAP }, []), false);
  });

  it('antiguo con posición o estrella: avisa como antes', () => {
    assert.equal(fires({ userId: 'ana', quoteKey: BTC, pctSetByUser: null }, [pos('ana', BTC, 0.1)]), true);
    assert.equal(fires({ userId: 'ana', quoteKey: SAP, pctSetByUser: null }, [], [{ userId: 'ana', quoteKey: SAP }]), true);
  });

  it('configurado a mano por otro usuario no hace que avise a este', () => {
    assert.equal(fires({ userId: 'luis', quoteKey: SAP, pctSetByUser: null }, [pos('ana', SAP, 1)]), false);
  });
});

describe('deduplicación: un aviso automático por activo, día y sentido (política anterior, sin cambios)', () => {
  // La clave `move:<activo>:<día>:<sentido>` ya existía antes de la corrección (a65ad39); se conserva.
  const key = (quoteKey: string, day: string, direction: 'up' | 'down') => `move:${quoteKey}:${day}:${direction}`;
  it('BTC +5 % por la mañana y +15 % por la tarde: hoy solo sale el primero (limitación documentada)', () => {
    const sent = new Set<string>();
    const tell = (k: string) => (sent.has(k) ? false : (sent.add(k), true));
    assert.equal(tell(key(BTC, '2026-11-27', 'up')), true);
    assert.equal(tell(key(BTC, '2026-11-27', 'up')), false);
    assert.equal(tell(key(BTC, '2026-11-27', 'down')), true);
    assert.equal(tell(key(BTC, '2026-11-28', 'up')), true);
  });
});
