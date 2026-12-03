/** MACROFASE 08 (R.1): separador de miles en los textos del servidor, igual que el cliente (D167). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { amountFormat, wholeText } from './money-text.ts';
import { eurosText } from './notice-text.ts';
import { euros } from './pays.ts';

test('separa miles desde las cuatro cifras y no cambia la precisión', () => {
  const two = amountFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.equal(two.format(1240), '1.240,00');
  assert.equal(two.format(999.5), '999,50');
  assert.equal(two.format(1234567.891), '1.234.567,89');
  assert.equal(wholeText(12000), '12.000');
  assert.equal(wholeText(-1500), '-1500'.replace('1500', '1.500'));
  assert.equal(amountFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 }), two, 'formateador reutilizado');
});

test('los avisos y los pagos compartidos usan el separador también en 4 cifras', () => {
  assert.equal(eurosText(1240.5), '1.240,50 €');
  assert.equal(eurosText(12345.6), '12.345,60 €');
  assert.equal(eurosText(99.9), '99,90 €');
  assert.match(euros(1500), /^1\.500,00\s€$/);
});
