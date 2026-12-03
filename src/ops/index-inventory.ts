/**
 * MACROFASE 06 (F): inventario de índices declarados en los modelos (sin conectar a la base).
 * Sirve para documentarlos, para la guarda de índices críticos (index-inventory.test.ts) y para comparar
 * con los índices reales de una base de desarrollo (scripts/index-check.ts, solo lectura).
 */
import mongoose from 'mongoose';

export type DeclaredIndex = { collection: string; model: string; keys: Record<string, unknown>; unique: boolean; ttlSeconds: number | null; partial: boolean; sparse: boolean };

export function declaredIndexes(models: mongoose.Model<any>[] = mongoose.modelNames().map((name) => mongoose.model(name))): DeclaredIndex[] {
  const out: DeclaredIndex[] = [];
  for (const model of models) {
    const collection = model.collection.collectionName;
    out.push({ collection, model: model.modelName, keys: { _id: 1 }, unique: true, ttlSeconds: null, partial: false, sparse: false });
    for (const [keys, options] of model.schema.indexes()) {
      const opts = (options || {}) as Record<string, unknown>;
      out.push({
        collection,
        model: model.modelName,
        keys: keys as Record<string, unknown>,
        unique: opts.unique === true,
        ttlSeconds: typeof opts.expireAfterSeconds === 'number' ? opts.expireAfterSeconds : null,
        partial: Boolean(opts.partialFilterExpression),
        sparse: opts.sparse === true,
      });
    }
  }
  return out;
}

export function keyText(keys: Record<string, unknown>): string {
  return Object.entries(keys).map(([k, v]) => `${k}:${v}`).join(', ');
}

/** ¿Hay un índice cuyo prefijo cubra exactamente estos campos en este orden? */
export function hasPrefix(indexes: DeclaredIndex[], collection: string, fields: string[]): boolean {
  return indexes.some((index) => {
    if (index.collection !== collection) return false;
    const names = Object.keys(index.keys);
    return fields.every((field, i) => names[i] === field);
  });
}
