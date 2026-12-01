/** RF8 (3.H): la política de precisión y el redondeo de siempre, fijados con pruebas de caracterización. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exceedsQuantity, MONEY_TOLERANCE, QUANTITY_TOLERANCE, sameMoney, withoutNegativeZero } from './precision.ts';
import { roundMoney, roundQty } from './finance.ts';

test('las tolerancias son las que ya usaba el código (nombrarlas no cambia cálculos)', () => {
  assert.equal(MONEY_TOLERANCE, 0.005);
  assert.equal(QUANTITY_TOLERANCE, 1e-8);
  assert.equal(sameMoney(10, 10.004), true);
  assert.equal(sameMoney(10, 10.006), false);
  assert.equal(exceedsQuantity(1.000000005, 1), false, 'ruido de coma flotante');
  assert.equal(exceedsQuantity(1.00000002, 1), true);
});

test('roundMoney no devuelve −0', () => {
  assert.ok(Object.is(roundMoney(-0.004), 0));
  assert.ok(Object.is(roundMoney(-0), 0));
  assert.ok(Object.is(withoutNegativeZero(-0), 0));
  assert.equal(roundMoney(-0.006), -0.01);
});

test('caracterización: el redondeo de dinero y cantidades sigue igual (D090: cambiarlo es decisión pendiente)', () => {
  // Casos de mitad exacta en decimal: el ajuste con EPSILON sube los positivos cercanos a 1.
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(10.005), 10.01);
  assert.equal(roundMoney(0.125), 0.13);
  // Asimetría conocida en negativos (Math.round redondea la mitad hacia +∞). Se conserva: ver D090.
  assert.equal(roundMoney(-0.125), -0.12);
  assert.equal(roundMoney(0.1 + 0.2), 0.3);
  assert.equal(roundQty(0.1 + 0.2), 0.3);
  assert.equal(roundQty(0.123456789), 0.12345679);
  assert.ok(Number.isNaN(roundMoney(Number.POSITIVE_INFINITY)));
});
