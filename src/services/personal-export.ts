/**
 * MACROFASE 06 (J.3): exportación de los datos personales propios (portabilidad), distinta de los informes.
 *
 * Recorre el catálogo de datos: toda colección marcada como exportable se incluye filtrada por el usuario de la
 * sesión, sin los campos secretos (hashes de contraseña y código, credenciales de huella, claves push, claves de
 * terceros). Los viajes compartidos en los que participa se incluyen tal y como los ve en la app.
 * Se descarga desde la propia sesión (sin URL pública, sin correo, sin enlaces que caduquen).
 */
import mongoose from 'mongoose';
import { DATA_CATALOG, type CatalogEntry } from '../privacy/data-catalog.js';
import { loadAllModels } from '../ops/load-models.js';

export const PERSONAL_EXPORT_SCHEMA = 'balance.personal-export.v1';

export function modelsByCollection(): Map<string, mongoose.Model<any>> {
  const out = new Map<string, mongoose.Model<any>>();
  for (const name of mongoose.modelNames()) {
    const model = mongoose.model(name);
    out.set(model.collection.collectionName, model);
  }
  return out;
}

/** Quita campos secretos (también dentro de subdocumentos de primer nivel) y los internos de Mongoose. */
export function stripSecrets(doc: Record<string, unknown>, secretFields: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    if (key === '__v' || secretFields.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

export type PersonalExport = {
  schema: string;
  exportedAt: string;
  notice: string;
  collections: Record<string, unknown[]>;
  excluded: { collection: string; reason: string }[];
};

/** Qué colecciones entran y cuáles no (con motivo). Puro: lo usan la ruta y las pruebas. */
export function exportPlan(catalog: CatalogEntry[] = DATA_CATALOG) {
  const included = catalog.filter((entry) => entry.exported === true);
  const excluded = catalog.filter((entry) => entry.exported !== true).map((entry) => ({ collection: entry.collection, reason: String(entry.exported) }));
  return { included, excluded };
}

export async function buildPersonalExport(userId: string, now = new Date()): Promise<PersonalExport> {
  await loadAllModels();
  const models = modelsByCollection();
  const oid = new mongoose.Types.ObjectId(userId);
  const { included, excluded } = exportPlan();
  const collections: Record<string, unknown[]> = {};
  for (const entry of included) {
    const model = models.get(entry.collection);
    if (!model) continue;
    let filter: Record<string, unknown>;
    if (entry.collection === 'pat_users') filter = { _id: oid };
    else if (entry.collection === 'pat_plans') filter = { $or: [{ userId: oid }, { 'members.userId': oid }] };
    else if (model.schema.path('userId')) filter = { userId: model.schema.path('userId').instance === 'String' ? userId : oid };
    else continue;
    const select = (entry.secretFields || []).map((field) => `-${field}`).join(' ');
    const rows = await model.find(filter).select(select).lean();
    collections[entry.collection] = (rows as Record<string, unknown>[]).map((row) => stripSecrets(row, entry.secretFields));
  }
  return {
    schema: PERSONAL_EXPORT_SCHEMA,
    exportedAt: now.toISOString(),
    notice: 'Copia de tus datos personales en Balance. No incluye contraseñas, códigos, credenciales de dispositivos ni claves de terceros. Los viajes compartidos aparecen como los ves en la app.',
    collections,
    excluded,
  };
}
