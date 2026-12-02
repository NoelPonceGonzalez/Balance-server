import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eurosText, percentText } from './notice-text.js';

test('importes y porcentajes de los avisos con un formato único', () => {
  assert.equal(eurosText(100.5), '100,50 €');
  assert.equal(eurosText(12345.6), '12.345,60 €');
  assert.equal(eurosText(50), '50,00 €');
  assert.equal(eurosText(Number.NaN), '0,00 €');
  assert.equal(percentText(-2.14), '2,1 %');
  assert.equal(percentText(10), '10,0 %');
});
