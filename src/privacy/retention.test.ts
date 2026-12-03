import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cutoff, retentionPolicy, RETENTION_TARGETS } from './retention.ts';

test('sin variables no se borra nada', () => {
  assert.deepEqual(retentionPolicy({}), { notificationsDays: null, adminLogDays: null });
  assert.equal(cutoff(null, new Date()), null);
});

test('mínimos: no se puede configurar una retención absurda', () => {
  const problems: string[] = [];
  assert.deepEqual(retentionPolicy({ NOTIFICATIONS_RETENTION_DAYS: '3', ADMIN_LOG_RETENTION_DAYS: '10' }, problems), { notificationsDays: null, adminLogDays: null });
  assert.equal(problems.length, 2);
  assert.deepEqual(retentionPolicy({ NOTIFICATIONS_RETENTION_DAYS: '365', ADMIN_LOG_RETENTION_DAYS: '1825' }), { notificationsDays: 365, adminLogDays: 1825 });
  assert.equal(cutoff(10, new Date('2026-12-11T00:00:00Z'))!.toISOString(), '2026-12-01T00:00:00.000Z');
});

test('la retención solo puede tocar avisos y registro de administración, nunca datos financieros', () => {
  assert.deepEqual([...RETENTION_TARGETS], ['pat_notifications', 'pat_ai_admin_log']);
  const text = fs.readFileSync(path.join(import.meta.dirname, 'retention.ts'), 'utf8');
  const deletes = [...text.matchAll(/(\w+)\.deleteMany\(/g)].map((m) => m[1]);
  assert.deepEqual(deletes, ['Notification', 'AiAdminLog']);
  for (const banned of ['Movement', 'Account', 'Holding', 'Plan', 'Snapshot', 'Receipt']) assert.ok(!text.includes(`${banned}.`), banned);
});
