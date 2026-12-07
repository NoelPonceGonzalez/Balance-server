/**
 * Toda dirección /api/… que usa el cliente existe en el servidor. Nació de un fallo real: el selector de dólares de
 * Mercado pedía /api/fx (la ruta es /api/market/fx) y se quedaba «buscando el cambio» para siempre.
 * Lee los dos repositorios como texto; si el cliente no está al lado (CI solo del servidor), se omite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const clientSrc = path.resolve(root, '..', '..', 'client', 'src');

function serverRoutes(): RegExp[] {
  const index = fs.readFileSync(path.join(root, 'index.ts'), 'utf8');
  const files = new Map<string, string>();
  for (const match of index.matchAll(/import ([^;]+?) from '\.\/((?:routes|security)\/[\w-]+)\.js'/g)) {
    for (const name of match[1].replace(/[{}]/g, ',').split(',').map((part) => part.trim()).filter(Boolean)) files.set(name, match[2]);
  }
  const out: string[] = [];
  for (const match of index.matchAll(/app\.(use|get|post|put|patch|delete)\('(\/api[^']*)',\s*([^)]*)\)/g)) {
    const [, verb, base, rest] = match;
    if (verb !== 'use') { out.push(base); continue; }
    for (const name of rest.match(/\b\w+\b/g) || []) {
      const file = files.get(name);
      if (!file) continue;
      const text = fs.readFileSync(path.join(root, `${file}.ts`), 'utf8');
      for (const route of text.matchAll(/\b\w+\.(?:get|post|put|patch|delete)\(\s*'([^']*)'/g)) out.push((base + route[1]).replace(/\/$/, '') || base);
    }
  }
  return out.map((route) => new RegExp(`^${route.replace(/:\w+/g, '[^/]+')}/?$`));
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [full] : [];
  });
}

/** Excepciones revisadas: prefijos que no son una llamada y un componente antiguo que ya no se usa. */
const REVIEWED = new Set(['/api/auth', '/api/finance', '/api/plans/pagos', '/api/plans/X/pago']);

test('las direcciones /api que usa el cliente existen en el servidor', { skip: !fs.existsSync(clientSrc) }, () => {
  const routes = serverRoutes();
  assert.ok(routes.length > 150, 'se han leído las rutas del servidor');
  const missing: string[] = [];
  for (const file of walk(clientSrc)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/([`'"])(\/api\/[^`'"\s]*)\1/g)) {
      const clean = match[2].split('?')[0].replace(/\$\{[^}]*\}/g, 'X').replace(/\/$/, '');
      // Direcciones que se completan con una variable al final (`/api/x/${id}/${accion}`) no se pueden comprobar aquí.
      if (/\/X\/X$/.test(clean) || REVIEWED.has(clean)) continue;
      if (!routes.some((route) => route.test(clean) || route.test(`${clean}/X`))) missing.push(`${clean}  (${path.relative(clientSrc, file)})`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});
