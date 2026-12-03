/**
 * MACROFASE 06 (I.3): huella de la base para ensayar una restauración. SOLO LECTURA.
 * Solo desarrollo o pruebas (la guarda de la configuración impide otra base fuera de producción; producción,
 * además, se rechaza siempre aquí: un ensayo de restauración nunca se hace sobre producción).
 *
 *   npx tsx src/scripts/backup-fingerprint.ts > antes.json          (antes de mongodump)
 *   …mongorestore en patrimonio_test…
 *   npx tsx src/scripts/backup-fingerprint.ts --comparar antes.json   (después; salida 2 si algo difiere)
 * Después, src/scripts/reconcile.ts comprueba que saldos, posiciones e históricos cuadran.
 */
import fs from 'node:fs';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { PRODUCTION_DATABASE } from '../config/db-guard.js';
import { DATA_CATALOG } from '../privacy/data-catalog.js';
import { compareFingerprints, Fingerprint } from '../ops/fingerprint.js';

const args = process.argv.slice(2);
const compareWith = args.includes('--comparar') ? args[args.indexOf('--comparar') + 1] : '';

void config;
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
await connectDB();
await new Promise((resolve) => setTimeout(resolve, 1000));
if (!isDbConnected()) {
  console.error('No hay conexión con MongoDB.');
  process.exit(1);
}
if (mongoose.connection.name === PRODUCTION_DATABASE) {
  console.error('Los ensayos de restauración no se hacen sobre producción.');
  await mongoose.disconnect();
  process.exit(1);
}

const db = mongoose.connection.db!;
const out: Record<string, { count: number; hash: string }> = {};
for (const entry of DATA_CATALOG) {
  const fp = new Fingerprint();
  const cursor = db.collection(entry.collection).find({}, { sort: { _id: 1 } });
  for await (const doc of cursor) fp.add(doc);
  out[entry.collection] = { count: fp.count, hash: fp.hex() };
}
await mongoose.disconnect();

if (compareWith) {
  const before = JSON.parse(fs.readFileSync(compareWith, 'utf8')).collections as typeof out;
  // Las colecciones efímeras (TTL de minutos, leases) pueden cambiar entre medias: se informan aparte.
  const volatile = new Set(['pat_rate_hits', 'pat_job_leases']);
  const diffs = compareFingerprints(before, out);
  const real = diffs.filter((d) => !volatile.has(d.collection));
  console.log(JSON.stringify({ database: mongoose.connection.name, differences: real, volatile: diffs.filter((d) => volatile.has(d.collection)) }, null, 2));
  process.exit(real.length ? 2 : 0);
}
console.log(JSON.stringify({ database: mongoose.connection.name, takenAt: new Date().toISOString(), collections: out }, null, 2));
