/**
 * Efectos externos reales (correo y notificaciones push).
 * Solo se envían en producción: en desarrollo y pruebas se omiten, para no escribir a
 * personas reales desde una base de desarrollo ni con datos sintéticos.
 */
export function externalEffectsEnabled(): boolean {
  return process.env.NODE_ENV === 'production';
}
