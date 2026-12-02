/**
 * MACROFASE 04 (B) — Fuente real del contexto: los servicios de Balance ya validados (financialContext).
 * Se importa bajo demanda para que la pasarela y sus pruebas no carguen la base de datos.
 * El id de usuario lo pone siempre el servidor (req.userId), nunca el modelo ni el cliente.
 */
import type { FinanceSource, FinancialContext, LoadOptions } from './types.js';

/** Horizonte del calendario que se carga: el máximo que acepta `upcoming`. */
export const CONTEXT_HORIZON_DAYS = 93;

export const serverFinanceSource: FinanceSource = {
  async load(userId: string, options: LoadOptions = {}): Promise<FinancialContext> {
    const { financialContext } = await import('../../services/financial-context.js');
    return financialContext(userId, { includeExtras: false, month: options.month ?? null, horizonDays: CONTEXT_HORIZON_DAYS });
  },
};
