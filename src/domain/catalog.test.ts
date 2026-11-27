import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CATALOG, catalogEntry, isRawValue, movers } from './catalog.js';
import { isQuoteId } from './market.js';

describe('catálogo de Mercado (Bloque F.1)', () => {
  it('cada símbolo es válido para Yahoo y aparece una sola vez', () => {
    const seen = new Set<string>();
    for (const group of CATALOG) {
      assert.ok(group.entries.length > 0, group.id);
      for (const entry of group.entries) {
        assert.ok(isQuoteId('yahoo', entry.symbol), `${entry.symbol} no es un id válido`);
        assert.ok(!seen.has(entry.symbol), `${entry.symbol} repetido`);
        assert.ok(entry.name.trim().length > 0, `${entry.symbol} sin nombre`);
        seen.add(entry.symbol);
      }
    }
  });

  it('no incluye valores en peniques ni en dólares taiwaneses (la conversión actual no los cubre)', () => {
    for (const group of CATALOG) {
      for (const entry of group.entries) {
        assert.ok(!entry.symbol.endsWith('.L') || entry.symbol === 'CSPX.L', `${entry.symbol} cotiza en GBp`);
        assert.ok(!entry.symbol.endsWith('.TW'), `${entry.symbol} cotiza en TWD`);
      }
    }
  });

  it('índices, divisas y rentabilidades se guardan tal cual, sin pasar a euros', () => {
    assert.equal(isRawValue('^IBEX'), true);
    assert.equal(isRawValue('EURUSD=X'), true);
    assert.equal(isRawValue('^TNX'), true);
    assert.equal(isRawValue('FTSEMIB.MI'), true);
    assert.equal(isRawValue('000001.SS'), true);
    assert.equal(isRawValue('GC=F'), false);
    assert.equal(isRawValue('AAPL'), false);
    assert.equal(isRawValue('SAN.MC'), false);
    for (const group of CATALOG.filter((row) => row.kind === 'index' || row.kind === 'fx' || row.kind === 'bond')) {
      for (const entry of group.entries) assert.equal(isRawValue(entry.symbol), true, entry.symbol);
    }
  });

  it('encuentra el grupo y el nombre de un símbolo', () => {
    assert.equal(catalogEntry('ITX.MC')?.group.id, 'es');
    assert.equal(catalogEntry('ITX.MC')?.entry.name, 'Inditex');
    assert.equal(catalogEntry('NG=F')?.entry.sub, 'Energía');
    assert.equal(catalogEntry('NOPE'), null);
  });
});

describe('mayores subidas y bajadas', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const rows = [
    { key: 'a', changePct: 4.2, fetchedAt: at(5) },
    { key: 'b', changePct: -3.1, fetchedAt: at(5) },
    { key: 'c', changePct: 9.9, fetchedAt: at(600) },
    { key: 'd', changePct: 1.1, fetchedAt: at(1) },
    { key: 'e', changePct: null, fetchedAt: at(1) },
    { key: 'f', changePct: -8, fetchedAt: at(1), error: 'sin datos' },
    { key: 'g', changePct: 0, fetchedAt: at(1) },
    { key: 'h', changePct: -0.4, fetchedAt: null },
  ];

  it('ordena por variación real y descarta lo viejo, lo que tiene error y lo que no tiene variación', () => {
    const result = movers(rows, now, 6 * 3_600_000);
    assert.deepEqual(result.up.map((row) => row.key), ['a', 'd']);
    assert.deepEqual(result.down.map((row) => row.key), ['b']);
  });

  it('no rellena: con pocos datos devuelve pocos', () => {
    const result = movers(rows.slice(0, 1), now, 6 * 3_600_000, 5);
    assert.equal(result.up.length, 1);
    assert.equal(result.down.length, 0);
  });
});
