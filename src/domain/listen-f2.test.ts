import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { keptPct } from './market.ts';

// Bloque F.2: cambiar solo los precios de un aviso no borra ni reactiva su porcentaje.
describe('POST /listen sin pct', () => {
  it('conserva el porcentaje del aviso que ya escuchaba', () => {
    assert.equal(keptPct({ thresholdPct: 4, watching: true }), 4);
    assert.equal(keptPct({ thresholdPct: 2.5, watching: true }), 2.5);
  });

  it('un registro creado solo (sin escuchar) no aporta su 3 % por defecto', () => {
    assert.equal(keptPct({ thresholdPct: 3, watching: false }), 0);
  });

  it('sin aviso previo o sin porcentaje: cero, como antes', () => {
    assert.equal(keptPct(null), 0);
    assert.equal(keptPct(undefined), 0);
    assert.equal(keptPct({ thresholdPct: 0, watching: true }), 0);
  });
});
