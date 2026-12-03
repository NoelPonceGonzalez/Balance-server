import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AI_HOSTS, commercialCheck, MARKET_PROVIDERS, maxRelativeDiff, providerOfHost } from './providers.ts';

const root = path.resolve(import.meta.dirname, '..');
/** Enlaces de documentación en comentarios y el origen propio de la app: no son fuentes de datos. */
const NOT_DATA = ['balance-client.vercel.app', 'platform.claude.com', 'ai.google.dev', 'aistudio.google.com', 'developers.openai.com'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.(test|integration)\.ts$/.test(entry.name) ? [full] : [];
  });
}

test('todo host externo que llama el servidor está en el inventario de proveedores', () => {
  const unknown = new Set<string>();
  for (const file of [...sourceFiles(path.join(root, 'services')), ...sourceFiles(path.join(root, 'ai', 'providers')), ...sourceFiles(path.join(root, 'domain'))]) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:https|wss):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) {
      const host = match[1].toLowerCase();
      if (providerOfHost(host) || AI_HOSTS.includes(host) || NOT_DATA.includes(host)) continue;
      unknown.add(`${path.relative(root, file)}: ${host}`);
    }
  }
  assert.deepEqual([...unknown], []);
});

test('cada proveedor tiene condiciones, riesgo y atribución documentados', () => {
  for (const p of MARKET_PROVIDERS) {
    assert.ok(p.terms.length > 20 && p.attribution && p.risk && p.hosts.length, p.id);
  }
  assert.equal(MARKET_PROVIDERS.find((p) => p.id === 'yahoo')!.commercial, 'no-permitido');
});

test('modo comercial: apagado no bloquea nada; encendido bloquea fuentes sin licencia confirmada', () => {
  assert.deepEqual(commercialCheck({}), { enabled: false, blocking: [] });
  const on = commercialCheck({ BALANCE_COMMERCIAL_MODE: 'on' });
  const ids = on.blocking.map((b) => b.id);
  for (const id of ['yahoo', 'coingecko', 'nasdaq', 'skinport']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('frankfurter'));
  assert.ok(!ids.includes('csfloat'), 'clave del propio usuario');
  const partly = commercialCheck({ BALANCE_COMMERCIAL_MODE: 'on', DATA_LICENSES_CONFIRMED: 'coingecko, nasdaq' });
  assert.ok(!partly.blocking.some((b) => b.id === 'coingecko' || b.id === 'nasdaq'));
  assert.ok(partly.blocking.some((b) => b.id === 'yahoo'));
});

test('comparar dos fuentes antes de sustituir una', () => {
  assert.deepEqual(maxRelativeDiff({ USD: 1.05, GBP: 0.85 }, { USD: 1.0521, GBP: 0.85 }), { key: 'USD', diff: Math.abs(1.05 - 1.0521) / 1.05 });
  assert.equal(maxRelativeDiff({ USD: 1 }, { JPY: 160 }), null);
});
