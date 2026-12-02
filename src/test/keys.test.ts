import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readIdempotencyKey } from '../domain/idempotency.ts';
import { testKey } from './keys.ts';

test('las claves de las pruebas cumplen el formato real del servidor', () => {
  for (const label of ['x1', 'hotel', 'captura-traspaso desde otra cartera propia (confirmado): captura parcial, lo demás no se toca', 'reloj', 'a'.repeat(300)]) {
    const key = testKey(label);
    assert.deepEqual(readIdempotencyKey(key), { ok: true, key }, label);
  }
  assert.equal(testKey('hotel'), testKey('hotel'));
  assert.notEqual(testKey('x1'), testKey('x2'));
  assert.notEqual(testKey('a b'), testKey('a-b'), 'etiquetas distintas no chocan aunque se limpien igual');
});
