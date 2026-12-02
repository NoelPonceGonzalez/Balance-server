/**
 * MACROFASE 04 (E) — Descubrimiento con consentimiento específico. Solo educación genérica por tipo de activo y tu
 * exposición actual a cada uno: ningún instrumento concreto, ningún ticker, ninguna rentabilidad esperada, ninguna
 * idoneidad. El descubrimiento de instrumentos concretos queda pendiente (necesita datos con licencia y revisión
 * regulatoria). Los textos son descripciones generales, iguales para todos los usuarios.
 */
import type { PortfolioAnalytics } from './analytics.js';

export interface AssetClassCard {
  key: string;
  title: string;
  what: string;
  risks: string[];
  liquidity: string;
  costs: string;
  /** Tu peso actual en esta clase (0–1) o null si no aplica o no se sabe. */
  yourShare: number | null;
}

const CARDS: Omit<AssetClassCard, 'yourShare'>[] = [
  { key: 'cash', title: 'Depósitos y cuentas remuneradas', what: 'Dinero en una entidad que paga un interés pactado.', risks: ['La inflación puede superar al interés.', 'Cobertura del fondo de garantía con límites por titular y entidad.'], liquidity: 'Alta o según el plazo pactado.', costs: 'Normalmente sin comisiones; revisa las condiciones.' },
  { key: 'money-market', title: 'Fondos monetarios', what: 'Fondos que invierten en deuda a muy corto plazo de alta calidad crediticia.', risks: ['Pueden tener rentabilidades bajas o negativas.', 'No son depósitos garantizados.'], liquidity: 'Alta (reembolso en pocos días).', costs: 'Comisión de gestión anual; compárala.' },
  { key: 'bonds', title: 'Renta fija', what: 'Préstamos a gobiernos o empresas a cambio de intereses.', risks: ['Si suben los tipos, baja el precio de los bonos ya emitidos.', 'Riesgo de impago del emisor.'], liquidity: 'Variable según el producto.', costs: 'Comisiones de custodia o de gestión si es un fondo.' },
  { key: 'etf', title: 'Fondos indexados y ETF', what: 'Vehículos que replican un índice con muchas empresas o bonos a la vez.', risks: ['Bajan cuando baja el mercado que replican.', 'Riesgo de divisa si el índice no es en euros.'], liquidity: 'Alta en mercado (ETF) o en pocos días (fondos).', costs: 'Comisión anual (TER) y, en ETF, la de compraventa del bróker.' },
  { key: 'stock', title: 'Acciones individuales', what: 'Participaciones en una sola empresa.', risks: ['Una sola empresa puede caer mucho o desaparecer.', 'Concentración si pesa mucho en la cartera.'], liquidity: 'Alta en mercados líquidos.', costs: 'Comisiones del bróker y, en el extranjero, de cambio de divisa.' },
  { key: 'crypto', title: 'Criptomonedas', what: 'Activos digitales sin emisor central ni flujos de caja.', risks: ['Caídas muy fuertes y rápidas.', 'Riesgos de custodia, fraude y regulación cambiante.'], liquidity: 'Alta en plataformas, pero con riesgo de la plataforma.', costs: 'Diferenciales y comisiones de la plataforma.' },
];

export function discoveryCards(analytics: PortfolioAnalytics): AssetClassCard[] {
  const share = (key: string) => analytics.byClass.find((row) => row.key === key)?.share ?? (analytics.value > 0 ? 0 : null);
  return CARDS.map((card) => ({ ...card, yourShare: ['etf', 'stock', 'crypto'].includes(card.key) ? share(card.key) : null }));
}

export const DISCOVERY_NOTE = 'Educación general por tipo de activo, igual para todos. No es una recomendación ni dice qué te conviene. Antes de invertir, lee el documento de datos fundamentales (KID) del producto y, si lo necesitas, pide asesoramiento a una entidad autorizada por la CNMV.';
