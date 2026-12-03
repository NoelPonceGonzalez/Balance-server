import type { AiErrorCode } from './types.js';

/** Mensajes para el usuario (sin detalles internos: ni proveedor, ni claves, ni prompts). */
const MESSAGE: Record<AiErrorCode, string> = {
  disabled: 'La inteligencia de Balance está desactivada en este momento.',
  feature_disabled: 'Esta función de inteligencia no está disponible ahora.',
  not_entitled: 'Tu plan no incluye esta función de inteligencia.',
  no_consent: 'Primero tienes que activar el uso de la inteligencia con tus datos.',
  not_configured: 'La inteligencia no está configurada en este servidor.',
  no_model: 'No hay ningún modelo disponible capaz de hacer esta tarea.',
  forbidden_task: 'Balance no ofrece recomendaciones personalizadas de compra o venta.',
  deterministic_task: 'Este cálculo lo hace Balance directamente, sin modelo.',
  budget_exhausted: 'Se ha alcanzado el límite de uso de la inteligencia por ahora.',
  quota_exhausted: 'Has agotado tu cuota de inteligencia de este periodo.',
  budget_unverifiable: 'No se ha podido comprobar el límite de uso; por seguridad no se ha hecho la consulta.',
  cost_unknown: 'El coste de este modelo no está registrado; por seguridad no se usa.',
  too_many_concurrent: 'Hay otra consulta en curso. Espera a que termine.',
  rate_limited: 'Demasiadas consultas seguidas. Vuelve a probar en un momento.',
  timeout: 'La consulta ha tardado demasiado y se ha cancelado.',
  cancelled: 'Consulta cancelada.',
  provider_error: 'El servicio de inteligencia ha devuelto un error.',
  provider_unavailable: 'El servicio de inteligencia no está disponible ahora.',
  invalid_response: 'La respuesta no tenía el formato esperado y se ha descartado.',
  bad_request: 'La consulta no es válida.',
  too_large: 'La consulta es demasiado larga.',
};

const STATUS: Partial<Record<AiErrorCode, number>> = {
  disabled: 503, feature_disabled: 503, not_entitled: 403, no_consent: 403, not_configured: 503, no_model: 503,
  forbidden_task: 403, deterministic_task: 400, budget_exhausted: 429, quota_exhausted: 429, budget_unverifiable: 503,
  cost_unknown: 503, too_many_concurrent: 429, rate_limited: 429, timeout: 504, cancelled: 499, provider_error: 502,
  provider_unavailable: 503, invalid_response: 502, bad_request: 400, too_large: 413,
};

export class AiError extends Error {
  code: AiErrorCode;
  /** Detalle técnico solo para el registro del servidor (nunca al cliente). */
  detail: string | null;
  /**
   * MACROFASE 05 (I.6): el proveedor contestó con un estado HTTP de error (no hubo generación que cobrar). Si es
   * false y la petición ya salió, el proveedor pudo cobrar: la reserva no se libera, queda como incierta.
   */
  received = false;
  constructor(code: AiErrorCode, detail: string | null = null) {
    super(MESSAGE[code]);
    this.code = code;
    this.detail = detail;
  }
  get status(): number {
    return STATUS[this.code] ?? 500;
  }
}

export const isAiError = (error: unknown): error is AiError => error instanceof AiError;

/** Lo que se puede enseñar al cliente de un error del gateway. */
export function publicError(error: unknown): { code: string; message: string; status: number } {
  if (isAiError(error)) return { code: error.code, message: error.message, status: error.status };
  return { code: 'provider_error', message: MESSAGE.provider_error, status: 500 };
}
