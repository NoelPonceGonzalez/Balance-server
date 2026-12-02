/**
 * 3.I — Ensayo de reconciliación antes de desplegar. SOLO LECTURA: lista índices, busca datos que impedirían crear los
 * índices únicos de la etapa 03 y genera el informe por usuario. No escribe, no corrige, no crea índices.
 *
 *   npx tsx src/scripts/reconcile.ts                 → todos los usuarios, resumen + hallazgos error/warning
 *   npx tsx src/scripts/reconcile.ts --json          → informe completo en JSON (para guardar como evidencia)
 *   npx tsx src/scripts/reconcile.ts --user <id>     → un usuario
 *
 * (Sin entrada en package.json: ese archivo tiene cambios del propietario sin confirmar y no se toca.)
 * Salida 0 = sin bloqueos; 2 = hay errores o datos que impedirían crear un índice único.
 *
 * La conexión pasa por la guarda de src/config (fail-closed): fuera de NODE_ENV=production solo patrimonio_dev o
 * patrimonio_test. Ejecutarlo contra producción es decisión del propietario y requiere arrancarlo él con ese entorno.
 */
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { PRODUCTION_DATABASE } from '../config/db-guard.js';
import { User } from '../models/User.js';
import { precheckIndexes, reconcileUser, type ReconciliationReport } from '../services/reconciliation.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const only = args.includes('--user') ? args[args.indexOf('--user') + 1] : '';

void config;
// Sin autoIndex: este script no debe crear ni tocar índices al conectar.
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
await connectDB();
await new Promise((resolve) => setTimeout(resolve, 1000));
if (!isDbConnected()) {
  console.error('No hay conexión con MongoDB.');
  process.exit(1);
}
// Además de la guarda de la configuración: la base de producción solo se lee si el propietario lo pide expresamente.
if (mongoose.connection.name === PRODUCTION_DATABASE && !args.includes('--leer-produccion')) {
  console.error(`Esta es la base de producción (${PRODUCTION_DATABASE}). Este ensayo solo la lee si lo pides con --leer-produccion.`);
  await mongoose.disconnect();
  process.exit(1);
}

const indexes = await precheckIndexes();
const users = only ? [{ _id: only }] : await User.find({}).select('_id').lean();
const reports: ReconciliationReport[] = [];
for (const user of users) reports.push(await reconcileUser(String(user._id)));

if (asJson) {
  console.log(JSON.stringify({ database: mongoose.connection.name, readOnly: true, indexes, reports }, null, 2));
} else {
  console.log(`Base: ${mongoose.connection.name} (solo lectura)`);
  for (const ix of indexes) {
    const state = ix.present ? 'presente' : 'FALTA';
    const block = ix.blockingDuplicates.length ? ` — ${ix.blockingDuplicates.length} grupo(s) que IMPIDEN crearlo` : ' — sin datos que lo impidan';
    console.log(`Índice ${ix.index} (${ix.collection}): ${state}${block}`);
  }
  for (const report of reports) {
    const { error, warning, info } = report.summary;
    console.log(`\nUsuario ${report.userId}: ${error} error(es), ${warning} aviso(s), ${info} informativo(s)`);
    for (const finding of report.findings.filter((f) => f.severity !== 'info')) {
      console.log(`  [${finding.severity}] ${finding.check}: ${finding.message} ${finding.ids.join(', ')}`);
    }
  }
}
const blocking = indexes.some((ix) => ix.blockingDuplicates.length > 0) || reports.some((r) => r.summary.error > 0);
await mongoose.disconnect();
process.exit(blocking ? 2 : 0);
