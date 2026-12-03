/**
 * MACROFASE 08 (K) — Reglas de las consultas de soporte. Puro.
 * Se recorta y se quitan caracteres de control; además se ocultan patrones que suelen ser secretos o datos
 * bancarios si el usuario los pega sin querer (IBAN, tarjetas, tokens largos). Mejor perder un dato de una consulta
 * que guardar una tarjeta.
 */
export const TICKET_CATEGORIES = ['error', 'idea', 'cuenta', 'suscripcion', 'datos', 'otro'] as const;

const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const TOKEN = /\b(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]{40,})\b/g;

export function redactSecrets(text: string): string {
  return text.replace(TOKEN, '[oculto]').replace(IBAN, '[cuenta oculta]').replace(CARD, '[número oculto]');
}

export function cleanTicketText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return redactSecrets(flat).slice(0, max);
}

/** Prioridades y estados que puede poner soporte. */
export const TICKET_STATUSES = ['open', 'answered', 'closed'] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high'] as const;
