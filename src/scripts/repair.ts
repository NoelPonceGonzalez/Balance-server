/**
 * B028 / 3.I — Propuestas de reparación. Por defecto es un ENSAYO (dry-run): lista lo que cambiaría y no escribe nada.
 *
 *   npx tsx src/scripts/repair.ts                   → ensayo de todos los usuarios (JSON)
 *   npx tsx src/scripts/repair.ts --user <id>       → un usuario
 *   npx tsx src/scripts/repair.ts --apply           → aplica SOLO las propuestas `safe`, y SOLO en patrimonio_dev o
 *                                                     patrimonio_test (nunca en producción, ni con NODE_ENV=production)
 *
 * Nunca inventa movimientos ni cambia importes; las propuestas `review` las decide el propietario.
 */
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { NON_PRODUCTION_DATABASES, isProductionEnv } from '../config/db-guard.js';
import { User } from '../models/User.js';
import { applySafeRepairs, proposeRepairs } from '../services/repairs.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const only = args.includes('--user') ? args[args.indexOf('--user') + 1] : '';

void config;
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
await connectDB();
await new Promise((resolve) => setTimeout(resolve, 1000));
if (!isDbConnected()) {
  console.error('No hay conexión con MongoDB.');
  process.exit(1);
}
const database = mongoose.connection.name;
const writable = (NON_PRODUCTION_DATABASES as readonly string[]).includes(database) && !isProductionEnv(process.env.NODE_ENV);
if (!(NON_PRODUCTION_DATABASES as readonly string[]).includes(database)) {
  console.error(`Base ${database}: las reparaciones solo se ensayan en ${NON_PRODUCTION_DATABASES.join(' o ')}. Para producción, copia la base primero.`);
  await mongoose.disconnect();
  process.exit(1);
}
if (apply && !writable) {
  console.error('Aplicar solo está permitido fuera de producción (NODE_ENV distinto de production).');
  await mongoose.disconnect();
  process.exit(1);
}

const users = only ? [{ _id: only }] : await User.find({}).select('_id').lean();
const report: { userId: string; proposals: Awaited<ReturnType<typeof proposeRepairs>>; applied?: Awaited<ReturnType<typeof applySafeRepairs>> }[] = [];
for (const user of users) {
  const userId = String(user._id);
  const proposals = await proposeRepairs(userId);
  report.push({ userId, proposals, ...(apply ? { applied: await applySafeRepairs(proposals) } : {}) });
}
console.log(JSON.stringify({ database, mode: apply ? 'apply-safe' : 'dry-run', report }, null, 2));
await mongoose.disconnect();
