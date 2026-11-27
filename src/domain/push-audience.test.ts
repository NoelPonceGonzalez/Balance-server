import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pushAudience } from './push-audience.ts';

describe('huella del destinatario de un aviso push', () => {
  it('coincide con la que calcula el cliente (mismo vector de prueba en los dos lados)', () => {
    assert.equal(pushAudience('665f0c2a9b1e4d0012345678'), 'c7eee0bbae6f0823');
  });
  it('es distinta para cada usuario y estable', () => {
    assert.notEqual(pushAudience('a'), pushAudience('b'));
    assert.equal(pushAudience('a'), pushAudience('a'));
    assert.equal(pushAudience('a').length, 16);
  });
});
