import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { limitFill } from './limits.ts';

const fx = 61410 / 56006;

describe('órdenes límite', () => {
  it('no compra bitcoin mientras esté por encima de 58.000 $', () => {
    assert.equal(limitFill({ spendEur: 1000, limitPrice: 58000, limitCurrency: 'USD' }, { priceEur: 56006, usdPerEur: fx }), null);
  });

  it('compra los 1.000 € de bitcoin al llegar a 58.000 $', () => {
    const fill = limitFill({ spendEur: 1000, limitPrice: 58000, limitCurrency: 'USD' }, { priceEur: 56006 * (58000 / 61410), usdPerEur: fx });
    assert.ok(fill);
    assert.equal(fill.quantity, Math.round((1000 / (58000 / fx)) * 1e8) / 1e8);
  });

  it('no compra ethereum a 1.575 € con límite 1.492 €', () => {
    assert.equal(limitFill({ spendEur: 500, limitPrice: 1492, limitCurrency: 'EUR' }, { priceEur: 1575, usdPerEur: fx }), null);
  });

  it('al tocar 1.492 € entran 500 € a ese precio, aunque el mercado se vaya más abajo', () => {
    const fill = limitFill({ spendEur: 500, limitPrice: 1492, limitCurrency: 'EUR' }, { priceEur: 1421, usdPerEur: fx });
    assert.deepEqual(fill, { priceEur: 1492, quantity: Math.round((500 / 1492) * 1e8) / 1e8 });
  });

  it('un límite en dólares no se ejecuta sin tipo de cambio', () => {
    assert.equal(limitFill({ spendEur: 1000, limitPrice: 58000, limitCurrency: 'USD' }, { priceEur: 50000, usdPerEur: 0 }), null);
  });
});
