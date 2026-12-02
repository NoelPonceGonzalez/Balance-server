/**
 * Bloque E — Una sola definición de qué es cada movimiento para Wealth, Investments y Personal Finance (D108).
 * Ninguna pantalla vuelve a decidirlo por su cuenta, así las cifras no se contradicen.
 *
 *  - Ingreso / gasto ordinario: income y expense (y la comisión de una cuenta que no es de inversión).
 *  - Devolución: ingreso con categoría de devolución o reembolso; resta del gasto de su categoría, no es ingreso.
 *  - Financiación: amortización o principal de un préstamo (gasto) y préstamo recibido (ingreso): mueven deuda,
 *    no son consumo ni renta. Los intereses de un préstamo sí son gasto (categoría normal).
 *  - Inversión: compras, ventas, aportaciones y retiradas en cuentas de inversión, comisiones de esas cuentas y los
 *    traspasos entre una cuenta de dinero y una de inversión (aportar o sacar dinero de invertir).
 *  - Rendimiento de inversión: dividendos, intereses y recompensas (reward). No es salario.
 *  - Interno: traspaso entre dos cuentas del mismo lado. No es ingreso ni gasto.
 *  - Ajuste: corrección de saldo. Ni ingreso, ni gasto, ni rendimiento.
 */
export type FlowClass = 'income' | 'expense' | 'refund' | 'financing' | 'investment' | 'investment_income' | 'internal' | 'adjustment';

export const FLOW_LABEL: Record<FlowClass, string> = {
  income: 'Ingresos',
  expense: 'Gastos',
  refund: 'Devoluciones',
  financing: 'Financiación',
  investment: 'Inversión',
  investment_income: 'Rendimiento de inversiones',
  internal: 'Traspasos entre tus cuentas',
  adjustment: 'Correcciones de saldo',
};

const REFUND = /devoluci|reembols|reintegr|abono de compra/i;
const PRINCIPAL = /amortizaci|principal/i;
const LOAN_IN = /pr[eé]stamo recibido|financiaci[oó]n recibida/i;

export interface ClassifiableMovement {
  type: string;
  category?: string | null;
  /** La cuenta del movimiento es de inversión (posiciones o bróker/exchange/monedero). */
  investAccount: boolean;
  /** La contrapartida (en traspasos) es de inversión. null si no hay contrapartida. */
  counterInvest?: boolean | null;
}

export function classifyMovement(move: ClassifiableMovement): FlowClass {
  const category = move.category || '';
  switch (move.type) {
    case 'income':
      if (REFUND.test(category)) return 'refund';
      if (LOAN_IN.test(category)) return 'financing';
      return 'income';
    case 'expense':
      if (PRINCIPAL.test(category)) return 'financing';
      return 'expense';
    case 'fee':
      return move.investAccount ? 'investment' : 'expense';
    case 'buy':
    case 'sell':
    case 'deposit':
    case 'withdrawal':
      return 'investment';
    case 'reward':
      return 'investment_income';
    case 'transfer':
      return move.counterInvest != null && move.counterInvest !== move.investAccount ? 'investment' : 'internal';
    case 'adjustment':
      return 'adjustment';
    default:
      return 'internal';
  }
}

/** ¿Cuenta como consumo o renta ordinaria? Solo gasto, ingreso y devolución (que resta del gasto). */
export function isOrdinary(cls: FlowClass): boolean {
  return cls === 'income' || cls === 'expense' || cls === 'refund';
}
