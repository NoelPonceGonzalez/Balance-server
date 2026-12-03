/**
 * MACROFASE 06 (F): guarda de índices críticos. Si alguien quita un índice del que dependen el aislamiento,
 * la integridad o una consulta frecuente, esta prueba falla. No crea índices ni conecta con ninguna base.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAllModels } from './load-models.ts';
import { declaredIndexes, hasPrefix } from './index-inventory.ts';

await loadAllModels();
const indexes = declaredIndexes();

test('las colecciones con dueño tienen un índice que empieza por userId', () => {
  const owned = new Set<string>();
  for (const row of indexes) if (Object.keys(row.keys)[0] === 'userId') owned.add(row.collection);
  const expected = ['pat_accounts', 'pat_movements', 'pat_holdings', 'pat_plans', 'pat_notifications', 'pat_snapshots', 'pat_budgets', 'pat_categories', 'pat_imports', 'pat_receipts', 'pat_alerts', 'pat_push_subs', 'pat_auth_sessions', 'pat_ai_reports', 'pat_ai_conversations', 'pat_ai_suggestions', 'pat_ai_usage', 'pat_ai_settings', 'pat_wealth_items', 'pat_idempotency'];
  for (const collection of expected) assert.ok(owned.has(collection), collection);
});

test('índices únicos de integridad presentes', () => {
  const unique = (collection: string, fields: string[]) =>
    indexes.some((i) => i.collection === collection && i.unique && fields.every((f, n) => Object.keys(i.keys)[n] === f) && Object.keys(i.keys).length === fields.length);
  assert.ok(unique('pat_idempotency', ['userId', 'key']));
  assert.ok(unique('pat_snapshots', ['userId', 'day']));
  assert.ok(unique('pat_movements', ['userId', 'importKey']));
  assert.ok(unique('pat_movements', ['limitOrderId']));
  assert.ok(unique('pat_users', ['email']));
  assert.ok(unique('pat_push_subs', ['endpoint']));
  assert.ok(unique('pat_ai_budget_counters', ['key']));
  assert.ok(unique('pat_ai_smart_events', ['userId', 'dedupeKey']));
});

test('consultas frecuentes cubiertas por un prefijo de índice', () => {
  const cases: [string, string[]][] = [
    ['pat_movements', ['userId', 'date']],
    ['pat_notifications', ['userId', 'createdAt']],
    ['pat_plans', ['members.userId']],
    ['pat_plans', ['kind']],
    ['pat_alerts', ['quoteKey']],
    ['pat_notifications', ['quoteKey']],
    ['pat_follows', ['quoteKey']],
    ['pat_ai_reservations', ['status', 'expiresAt']],
    ['pat_ai_usage', ['userId', 'at']],
    ['pat_auth_sessions', ['userId', 'revokedAt', 'lastUsedAt']],
    ['pat_imports', ['userId', 'createdAt']],
  ];
  for (const [collection, fields] of cases) assert.ok(hasPrefix(indexes, collection, fields), `${collection}: ${fields.join(',')}`);
});

test('los datos temporales caducan solos (TTL)', () => {
  for (const collection of ['pat_idempotency', 'pat_ai_conversations', 'pat_ai_usage', 'pat_ai_budget_counters', 'pat_auth_sessions', 'pat_ai_smart_events', 'pat_ai_suggestions']) {
    assert.ok(indexes.some((i) => i.collection === collection && i.ttlSeconds !== null), collection);
  }
});
