/**
 * MACROFASE 06 (F): imprime en Markdown los índices declarados en los modelos. No conecta con ninguna base.
 *   npx tsx src/scripts/index-report.ts > inventario.md
 */
import { loadAllModels } from '../ops/load-models.js';
import { declaredIndexes, keyText } from '../ops/index-inventory.js';

await loadAllModels();
const rows = declaredIndexes();
const by = new Map<string, string[]>();
for (const row of rows) {
  if (Object.keys(row.keys).length === 1 && row.keys._id) continue;
  const flags = [row.unique ? 'único' : '', row.ttlSeconds !== null ? `TTL ${row.ttlSeconds}s` : '', row.partial ? 'parcial' : '', row.sparse ? 'disperso' : ''].filter(Boolean).join(', ');
  const list = by.get(row.collection) || [];
  list.push(`\`${keyText(row.keys)}\`${flags ? ` (${flags})` : ''}`);
  by.set(row.collection, list);
}
console.log('| Colección | Índices declarados (además de _id) |');
console.log('|---|---|');
for (const [collection, list] of [...by].sort()) console.log(`| ${collection} | ${list.join('<br>')} |`);
