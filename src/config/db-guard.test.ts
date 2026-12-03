import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDatabaseAllowed, databaseNameOf } from './db-guard.ts';

test('lee el nombre de la base de cualquier cadena de MongoDB', () => {
  assert.equal(databaseNameOf('mongodb+srv://u:p@cluster0.example.mongodb.net/patrimonio?retryWrites=true'), 'patrimonio');
  assert.equal(databaseNameOf('mongodb://127.0.0.1:27017/patrimonio_dev'), 'patrimonio_dev');
  assert.equal(databaseNameOf('mongodb://h1:1,h2:2/patrimonio_test?replicaSet=rs0'), 'patrimonio_test');
  assert.equal(databaseNameOf('mongodb://u:p%40ss@host/patrimonio_dev'), 'patrimonio_dev');
  assert.equal(databaseNameOf('mongodb://127.0.0.1:27017'), '');
  assert.equal(databaseNameOf('mongodb://127.0.0.1:27017/'), '');
});

test('fuera de producción solo deja patrimonio_dev y patrimonio_test', () => {
  for (const env of ['development', 'test', undefined, '', 'staging', 'Production']) {
    assert.equal(assertDatabaseAllowed(env, 'patrimonio_dev'), 'patrimonio_dev');
    assert.equal(assertDatabaseAllowed(env, 'patrimonio_test'), 'patrimonio_test');
    assert.throws(() => assertDatabaseAllowed(env, 'patrimonio'), /Fuera de producción/);
    assert.throws(() => assertDatabaseAllowed(env, ''), /sin base/);
    assert.throws(() => assertDatabaseAllowed(env, 'test'), /Fuera de producción/);
    assert.throws(() => assertDatabaseAllowed(env, 'patrimonio_dev_copia'), /Fuera de producción/);
  }
});

test('producción mantiene su comportamiento y nadie usa la base de Powerlifting', () => {
  assert.equal(assertDatabaseAllowed('production', 'patrimonio'), 'patrimonio');
  assert.throws(() => assertDatabaseAllowed('production', 'powerlifting'), /Powerlifting/);
  assert.throws(() => assertDatabaseAllowed('development', 'powerlifting'), /Powerlifting/);
});

test('el error no enseña la cadena de conexión', () => {
  try {
    assertDatabaseAllowed('development', databaseNameOf('mongodb+srv://usuario:secreto@cluster.example.net/patrimonio'));
    assert.fail('tenía que fallar');
  } catch (error) {
    assert.ok(!String((error as Error).message).includes('secreto'));
    assert.ok(!String((error as Error).message).includes('usuario'));
  }
});

test('MACROFASE 06: patrimonio_staging solo con NODE_ENV=staging exacto', () => {
  assert.equal(assertDatabaseAllowed('staging', 'patrimonio_staging'), 'patrimonio_staging');
  for (const env of ['development', 'test', undefined, '', 'Staging', 'STAGING', 'staging ']) {
    assert.throws(() => assertDatabaseAllowed(env, 'patrimonio_staging'), /Fuera de producción/);
  }
  assert.throws(() => assertDatabaseAllowed('staging', 'patrimonio'), /Fuera de producción/);
  assert.throws(() => assertDatabaseAllowed('staging', 'powerlifting'), /Powerlifting/);
});
