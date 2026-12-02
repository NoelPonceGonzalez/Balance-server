/**
 * Claves de idempotencia para las pruebas. El servidor exige el formato real (`KEY_PATTERN`: 16–128 caracteres, letras,
 * números y `_.:-`), así que las pruebas no pueden usar etiquetas cortas como «hotel». La misma etiqueta da siempre la
 * misma clave (para probar reintentos) y etiquetas distintas, claves distintas.
 */
export function testKey(label: string): string {
  const clean = label.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'clave';
  let hash = 2166136261;
  for (let index = 0; index < label.length; index += 1) hash = Math.imul(hash ^ label.charCodeAt(index), 16777619) >>> 0;
  return `prueba-${clean}-${hash.toString(16).padStart(8, '0')}`;
}
