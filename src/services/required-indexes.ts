import type mongoose from 'mongoose';

const ready = new Map<string, Promise<void>>();

/**
 * Asegura que existen los índices únicos de los que depende la integridad y, si no se pueden crear
 * (por ejemplo, datos antiguos que los violan), falla: mejor no operar que operar sin la protección.
 */
export function requireIndexes(model: mongoose.Model<any>, names: string[]): Promise<void> {
  const id = `${model.collection.collectionName}:${names.join(',')}`;
  let pending = ready.get(id);
  if (!pending) {
    pending = (async () => {
      await model.init();
      await model.createIndexes();
      const indexes = await model.collection.indexes();
      for (const name of names) {
        if (!indexes.some((index) => index.name === name && index.unique === true)) {
          throw new Error(`Falta el índice único ${model.collection.collectionName}.${name}.`);
        }
      }
    })().catch((error) => {
      ready.delete(id);
      throw error;
    });
    ready.set(id, pending);
  }
  return pending;
}
