/**
 * MACROFASE 06 (F): comprobación de índices SOLO LECTURA (desarrollo o pruebas; producción solo con --leer-produccion,
 * y aun así sin escribir). Compara los índices declarados en los modelos con los reales, busca duplicados que
 * impedirían crear un índice único que falte y, con --explain <userId>, enseña el plan de las consultas frecuentes.
 * No crea, borra ni modifica índices ni datos.
 *
 *   npx tsx src/scripts/index-check.ts [--json] [--explain <userId>]
 * Salida 0 = todo presente; 2 = faltan índices o hay duplicados que los bloquean.
 */
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { PRODUCTION_DATABASE } from '../config/db-guard.js';
import { loadAllModels } from '../ops/load-models.js';
import { declaredIndexes, keyText } from '../ops/index-inventory.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const explainUser = args.includes('--explain') ? args[args.indexOf('--explain') + 1] : '';

void config;
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
await loadAllModels();
await connectDB();
await new Promise((resolve) => setTimeout(resolve, 1000));
if (!isDbConnected()) {
  console.error('No hay conexión con MongoDB.');
  process.exit(1);
}
if (mongoose.connection.name === PRODUCTION_DATABASE && !args.includes('--leer-produccion')) {
  console.error(`Esta es la base de producción (${PRODUCTION_DATABASE}). Solo se lee si lo pides con --leer-produccion.`);
  await mongoose.disconnect();
  process.exit(1);
}

const db = mongoose.connection.db!;
const declared = declaredIndexes().filter((row) => !(Object.keys(row.keys).length === 1 && row.keys._id));
const existing = new Map<string, { key: Record<string, unknown>; unique?: boolean; name: string }[]>();
for (const collection of new Set(declared.map((row) => row.collection))) {
  try {
    existing.set(collection, (await db.collection(collection).indexes()) as never);
  } catch {
    existing.set(collection, []);
  }
}

const sameKeys = (a: Record<string, unknown>, b: Record<string, unknown>) => keyText(a) === keyText(b);
const findings: { collection: string; index: string; state: 'presente' | 'falta'; unique: boolean; duplicateGroups?: number }[] = [];
for (const row of declared) {
  const present = (existing.get(row.collection) || []).some((ix) => sameKeys(ix.key, row.keys));
  const item: (typeof findings)[number] = { collection: row.collection, index: keyText(row.keys), state: present ? 'presente' : 'falta', unique: row.unique };
  if (!present && row.unique && !row.partial) {
    const group = Object.fromEntries(Object.keys(row.keys).map((k) => [k.replace(/\./g, '_'), `$${k}`]));
    const dupes = await db.collection(row.collection).aggregate([{ $group: { _id: group, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: 'groups' }]).toArray();
    item.duplicateGroups = Number(dupes[0]?.groups || 0);
  }
  findings.push(item);
}
const extra: { collection: string; index: string }[] = [];
for (const [collection, list] of existing) {
  for (const ix of list) {
    if (ix.name === '_id_') continue;
    if (!declared.some((row) => row.collection === collection && sameKeys(row.keys, ix.key))) extra.push({ collection, index: keyText(ix.key) });
  }
}

const plans: { query: string; stage: string; docsExamined: number; keysExamined: number }[] = [];
if (explainUser && mongoose.isValidObjectId(explainUser)) {
  const userId = new mongoose.Types.ObjectId(explainUser);
  const probes: [string, string, Record<string, unknown>, Record<string, 1 | -1>][] = [
    ['movimientos recientes', 'pat_movements', { userId }, { date: -1 }],
    ['notificaciones', 'pat_notifications', { userId }, { createdAt: -1 }],
    ['viajes compartidos', 'pat_plans', { $or: [{ userId }, { 'members.userId': userId }] }, {}],
    ['informes', 'pat_ai_reports', { userId }, { generatedAt: -1 }],
  ];
  for (const [label, collection, filter, sort] of probes) {
    const explained = (await db.collection(collection).find(filter).sort(sort).limit(50).explain('executionStats')) as { queryPlanner?: { winningPlan?: unknown }; executionStats?: { totalDocsExamined?: number; totalKeysExamined?: number } };
    const stage = JSON.stringify(explained.queryPlanner?.winningPlan ?? {}).includes('COLLSCAN') ? 'COLLSCAN' : 'IXSCAN';
    plans.push({ query: label, stage, docsExamined: explained.executionStats?.totalDocsExamined ?? 0, keysExamined: explained.executionStats?.totalKeysExamined ?? 0 });
  }
}

const missing = findings.filter((f) => f.state === 'falta');
const blocked = missing.filter((f) => (f.duplicateGroups || 0) > 0);
if (asJson) {
  console.log(JSON.stringify({ database: mongoose.connection.name, readOnly: true, findings, extra, plans }, null, 2));
} else {
  console.log(`Base: ${mongoose.connection.name} (solo lectura)`);
  console.log(`Índices declarados: ${findings.length}; faltan ${missing.length}; bloqueados por duplicados ${blocked.length}; no declarados ${extra.length}.`);
  for (const f of missing) console.log(`  FALTA ${f.collection} { ${f.index} }${f.unique ? ' único' : ''}${f.duplicateGroups ? ` — ${f.duplicateGroups} grupo(s) duplicados lo impiden` : ''}`);
  for (const e of extra) console.log(`  no declarado: ${e.collection} { ${e.index} }`);
  for (const p of plans) console.log(`  explain «${p.query}»: ${p.stage}, ${p.keysExamined} claves y ${p.docsExamined} documentos examinados`);
}
await mongoose.disconnect();
process.exit(missing.length || blocked.length ? 2 : 0);
