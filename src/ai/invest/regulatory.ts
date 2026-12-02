/**
 * MACROFASE 04 (E) — Límites regulatorios de la inteligencia de inversión.
 *
 * Asesoramiento en materia de inversión = recomendación personalizada (presentada como idónea para esa persona o
 * basada en sus circunstancias) sobre un instrumento financiero concreto: comprar, vender, suscribir, canjear,
 * reembolsar, mantener… Es un servicio de inversión regulado (MiFID II; en España, LMVSI y supervisión de la CNMV), y
 * hacerlo de forma automatizada conlleva las mismas obligaciones. Un aviso legal por sí solo no lo convierte en una
 * actividad no regulada. ESMA (declaración de 30-05-2024 sobre IA y servicios de inversión; aviso a inversores de
 * 25-03-2025) insiste en idoneidad, transparencia sobre el uso de IA, registros y control de resultados poco fiables.
 *
 * Decisión técnica (pendiente de revisión legal y aprobación del propietario): Balance NO emite recomendaciones
 * personalizadas de comprar, vender o mantener instrumentos concretos. Lo que sí hace: describir la cartera del
 * usuario con sus propios datos, cálculos deterministas, escenarios hipotéticos y observaciones informativas sin
 * verbo de acción, y educación genérica por tipo de activo (sin instrumentos concretos) con consentimiento específico.
 */
export const REGULATED_RECOMMENDATIONS_ENABLED = false as const;

export const REGULATORY_NOTE =
  'Información sobre tu propia cartera, no asesoramiento de inversión. Balance no recomienda comprar, vender ni mantener ningún activo concreto: eso es un servicio regulado (MiFID II, supervisión de la CNMV) y está desactivado hasta una revisión legal.';

/** Palabras que convierten un texto informativo en una recomendación de transacción. */
const ACTION = /\b(compra|comprar|compre|vende|vender|venda|mant[eé]n|mantener|mantenga|deshazte|deshacer|reduce|reducir|aumenta|aumentar|ampl[ií]a|ampliar|rebalancea|rebalancear|invierte|invertir|deber[ií]as|te recomiendo|recomendamos|recomendable|aconsejable|conviene)\b/i;

/** true si un texto contiene lenguaje de recomendación de transacción (se usa para filtrar textos generados). */
export function soundsLikeAdvice(text: string): boolean {
  return ACTION.test(text.normalize('NFC'));
}
