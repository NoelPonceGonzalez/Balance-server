/**
 * MongoDB efímero con replica set de un nodo, para pruebas de integración con transacciones.
 * Necesita la dependencia de desarrollo `mongodb-memory-server` (descarga `mongod` la primera vez).
 *
 * Uso: llamar a startTestDatabase() ANTES de importar modelos o servicios, porque la configuración
 * (src/config/env.ts) comprueba la base al cargarse y solo admite patrimonio_test fuera de producción.
 */
import mongoose from 'mongoose';

export const TEST_DATABASE = 'patrimonio_test';

type ReplSet = { getUri(): string; stop(): Promise<unknown> };
let replSet: ReplSet | null = null;

export async function startTestDatabase(): Promise<string> {
  const moduleName = 'mongodb-memory-server';
  let lib: { MongoMemoryReplSet: { create(options: object): Promise<ReplSet> } };
  try {
    lib = await import(moduleName);
  } catch {
    throw new Error('Falta la dependencia de desarrollo mongodb-memory-server. Ejecuta: npm install -D mongodb-memory-server');
  }
  replSet = await lib.MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const base = replSet.getUri();
  const uri = base.replace(/\/(\?|$)/, `/${TEST_DATABASE}$1`);
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = uri;
  process.env.JWT_SECRET = 'solo-para-pruebas-de-integracion';
  await mongoose.connect(uri, { dbName: TEST_DATABASE });
  if (mongoose.connection.name !== TEST_DATABASE) throw new Error(`Conectado a ${mongoose.connection.name}, no a ${TEST_DATABASE}.`);
  return uri;
}

/** Vacía todas las colecciones de la base de pruebas (solo patrimonio_test, en memoria). */
export async function clearTestDatabase(): Promise<void> {
  if (mongoose.connection.name !== TEST_DATABASE) throw new Error('Solo se vacía la base de pruebas en memoria.');
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((collection) => collection.deleteMany({})));
}

export async function stopTestDatabase(): Promise<void> {
  await mongoose.disconnect();
  await replSet?.stop();
  replSet = null;
}
