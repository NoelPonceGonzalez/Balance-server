/**
 * MACROFASE 06 (D): guarda estática de aislamiento entre usuarios.
 *
 * Recorre las rutas HTTP y comprueba que toda consulta sobre una colección con dueño (modelos con `userId`)
 * filtra por el usuario de la sesión (o por pertenencia a un plan compartido) en el propio filtro.
 * No sustituye a las pruebas de integración entre usuarios: impide que una ruta nueva olvide el filtro.
 * Las excepciones están listadas con su motivo; añadir una exige justificarla aquí.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function ownedModels(): Set<string> {
  const owned = new Set<string>();
  for (const file of fs.readdirSync(path.join(root, 'models'))) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const text = fs.readFileSync(path.join(root, 'models', file), 'utf8');
    // Cada `export const X = mongoose.model(..., XSchema ...)` cuyo esquema declara userId.
    for (const match of text.matchAll(/export const (\w+) = mongoose\.model(?:<[^>]*>)?\(\s*'[^']+',\s*(\w+)/g)) {
      const schema = match[2];
      const start = text.indexOf(`const ${schema} = new mongoose.Schema`);
      if (start < 0) continue;
      const body = text.slice(start, start + 4000);
      if (/\buserId\s*:/.test(body.slice(0, body.indexOf('\n);') > 0 ? body.indexOf('\n);') : body.length))) owned.add(match[1]);
    }
  }
  return owned;
}

/** Texto del primer argumento de una llamada que empieza en `open` (posición del paréntesis). */
function firstArgument(text: string, open: number): string {
  let depth = 0;
  for (let i = open + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') {
      if (depth === 0) return text.slice(open + 1, i);
      depth -= 1;
    } else if (ch === ',' && depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

const OWNER = /\buserId\b|members\.userId|\bowner\s*\(|\bmine\b/;

/** Excepciones revisadas: [archivo, modelo, fragmento del filtro, motivo]. */
const REVIEWED: [string, string, string, string][] = [
  ['plans.ts', 'Plan', 'joinCode', 'Unirse con código de invitación: el código es el secreto y la ruta solo añade al propio usuario.'],
  ['market.ts', 'PushSub', '{ endpoint }', 'Reasignar el avisador de un dispositivo al usuario que se suscribe ahora (dispositivo compartido): el endpoint es una URL secreta que solo conoce ese navegador, y el set pone el userId de la sesión.'],
  ['movements.ts', 'Movement', 'filter', 'El filtro se construye arriba con userId del token (filter = { userId, ... }).'],
];

const QUERY = /\b([A-Z]\w+)\.(find|findOne|findById|findOneAndUpdate|findOneAndDelete|findByIdAndUpdate|findByIdAndDelete|updateOne|updateMany|deleteOne|deleteMany|countDocuments|exists|distinct|aggregate)\(/g;

test('toda consulta de las rutas sobre datos con dueño filtra por el usuario', () => {
  const owned = ownedModels();
  assert.ok(owned.has('Movement') && owned.has('Account') && owned.has('ReportSnapshot'), 'no se reconocen los modelos con dueño');
  const problems: string[] = [];
  const dir = path.join(root, 'routes');
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.ts') || file.includes('.test.')) continue;
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const match of text.matchAll(QUERY)) {
      const [, model, method] = match;
      if (!owned.has(model)) continue;
      const arg = firstArgument(text, match.index! + match[0].length - 1);
      if (method.startsWith('findById')) {
        // Solo se admite para releer un documento que la misma ruta acaba de crear o comprobar.
        if (!/outcome\.body|created\.body|holding\._id|saved|\._id\b/.test(arg)) problems.push(`${file}: ${model}.${method}(${arg.trim().slice(0, 60)})`);
        continue;
      }
      if (OWNER.test(arg)) continue;
      if (method === 'aggregate' && /\$match[\s\S]{0,200}userId/.test(text.slice(match.index!, match.index! + 600))) continue;
      if (REVIEWED.some(([f, m, frag]) => f === file && m === model && arg.includes(frag))) continue;
      const line = text.slice(0, match.index).split('\n').length;
      problems.push(`${file}:${line}: ${model}.${method}(${arg.replace(/\s+/g, ' ').trim().slice(0, 80)})`);
    }
  }
  assert.deepEqual(problems, [], `Consultas sin filtro de usuario:\n${problems.join('\n')}`);
});

test('el filtro construido de movimientos incluye el usuario del token', () => {
  const text = fs.readFileSync(path.join(root, 'routes', 'movements.ts'), 'utf8');
  assert.match(text, /const filter[^=]*=\s*\{\s*userId/);
});
