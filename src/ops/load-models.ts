/** MACROFASE 06 (F/J): carga todos los modelos (sin conectar) para inventarios y guardas. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadAllModels(dir = path.resolve(import.meta.dirname, '..', 'models')): Promise<string[]> {
  const files = fs.readdirSync(dir).filter((f) => /\.(ts|js)$/.test(f) && !f.includes('.test.') && !f.endsWith('.d.ts'));
  for (const file of files) await import(pathToFileURL(path.join(dir, file)).href);
  return files;
}
