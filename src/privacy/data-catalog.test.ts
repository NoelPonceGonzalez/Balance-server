/**
 * MACROFASE 06 (I/J): el catálogo de datos coincide con los modelos, con el borrado de cuenta y con la exportación.
 * Si alguien añade una colección con datos de usuario y no decide qué pasa al borrar o exportar, esta prueba falla.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { loadAllModels } from '../ops/load-models.ts';
import { DATA_CATALOG } from './data-catalog.ts';
import { exportPlan, stripSecrets } from '../services/personal-export.ts';

await loadAllModels();
const models = mongoose.modelNames().map((name) => mongoose.model(name));
const root = path.resolve(import.meta.dirname, '..');

test('el catálogo cubre todas las colecciones de los modelos, sin duplicados', () => {
  const names = DATA_CATALOG.map((entry) => entry.collection);
  assert.equal(new Set(names).size, names.length);
  const missing = models.map((m) => m.collection.collectionName).filter((c) => !names.includes(c));
  assert.deepEqual(missing, []);
});

test('toda colección con userId tiene decidido qué pasa al borrar y al exportar', () => {
  for (const model of models) {
    if (!model.schema.path('userId')) continue;
    const entry = DATA_CATALOG.find((e) => e.collection === model.collection.collectionName)!;
    assert.notEqual(entry.personal, 'no', entry.collection);
    assert.ok(['borrar', 'anonimizar', 'compartido', 'caduca'].includes(entry.onDelete), entry.collection);
  }
});

test('el borrado de cuenta elimina todas las colecciones marcadas «borrar»', () => {
  const text = fs.readFileSync(path.join(root, 'services', 'delete-user.ts'), 'utf8');
  const byCollection = new Map(models.map((m) => [m.collection.collectionName, m.modelName]));
  const exportName = (collection: string) => {
    const modelName = byCollection.get(collection);
    if (!modelName) return null;
    // nombre exportado de la constante: se busca el import que lo trae
    const model = models.find((m) => m.modelName === modelName)!;
    const file = fs.readdirSync(path.join(root, 'models')).find((f) => fs.readFileSync(path.join(root, 'models', f), 'utf8').includes(`'${model.modelName}'`));
    const source = fs.readFileSync(path.join(root, 'models', file!), 'utf8');
    return new RegExp(`export const (\\w+) = mongoose\\.model(?:<[^>]*>)?\\(\\s*'${model.modelName}'`).exec(source)?.[1] ?? null;
  };
  const missing: string[] = [];
  for (const entry of DATA_CATALOG.filter((e) => e.onDelete === 'borrar')) {
    const name = exportName(entry.collection);
    if (!name) continue; // colección sin modelo todavía (p. ej. administración desactivada)
    if (entry.collection === 'pat_users') {
      if (!/User\.deleteOne\(\{ _id: userId \}\)/.test(text)) missing.push(entry.collection);
      continue;
    }
    if (!new RegExp(`\\b${name}\\.deleteMany\\(`).test(text)) missing.push(`${entry.collection} (${name})`);
  }
  assert.deepEqual(missing, []);
  assert.match(text, /AiAdminLog\.updateMany\(\{ target: String\(userId\) \}/);
});

test('la exportación personal incluye lo exportable y explica lo excluido', () => {
  const { included, excluded } = exportPlan();
  for (const collection of ['pat_users', 'pat_movements', 'pat_accounts', 'pat_receipts', 'pat_plans', 'pat_ai_settings', 'pat_ai_conversations']) {
    assert.ok(included.some((e) => e.collection === collection), collection);
  }
  for (const collection of ['pat_push_subs', 'pat_csfloat_keys', 'pat_idempotency']) {
    const row = excluded.find((e) => e.collection === collection);
    assert.ok(row && row.reason.length > 5, collection);
  }
});

test('nunca salen secretos en la exportación', () => {
  const users = DATA_CATALOG.find((e) => e.collection === 'pat_users')!;
  const out = stripSecrets({ _id: 1, name: 'Ana', email: 'a@x', passwordHash: 'h', lockHash: 'l', passkeys: [], resetCodeHash: 'r', __v: 3 }, users.secretFields);
  assert.deepEqual(Object.keys(out).sort(), ['_id', 'email', 'name']);
  const sessions = DATA_CATALOG.find((e) => e.collection === 'pat_auth_sessions')!;
  assert.ok(sessions.secretFields!.includes('currentHash') && sessions.secretFields!.includes('previous'));
});
