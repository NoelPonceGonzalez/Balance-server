/**
 * Bloque E — Una sola definición de qué es cada movimiento para Wealth, Investments y Personal Finance (D108).
 * Ninguna pantalla vuelve a decidirlo por su cuenta, así las cifras no se contradicen.
 *
 *  - Ingreso / gasto ordinario: income y expense (y la comisión de una cuenta que no es de inversión).
 *  - Devolución: resta del gasto de su categoría, no es ingreso.
 *  - Financiación: principal de una deuda (pagado o recibido): mueve deuda, no es consumo ni renta. Los intereses
 *    de una deuda sí son gasto.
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

/**
 * MACROFASE 03 (2.1): significado financiero explícito, separado de la categoría visual. `flowKind` se guarda en el
 * movimiento cuando el usuario lo elige; si no, se deduce del tipo (y, solo para las dos convenciones antiguas de
 * D108, de la categoría, marcándolo como deducido y para revisar). Nada se reclasifica en la base de datos.
 */
export const FLOW_KINDS = [
  'income', 'expense', 'refund', 'transfer', 'contribution', 'withdrawal', 'investment_buy', 'investment_sell',
  'dividend', 'interest', 'fee', 'debt_principal', 'debt_interest', 'balance_adjustment',
] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

export const FLOW_KIND_LABEL: Record<FlowKind, string> = {
  income: 'Ingreso ordinario', expense: 'Gasto ordinario', refund: 'Devolución', transfer: 'Transferencia',
  contribution: 'Aportación externa', withdrawal: 'Retirada', investment_buy: 'Compra de inversión',
  investment_sell: 'Venta de inversión', dividend: 'Dividendo', interest: 'Interés', fee: 'Comisión',
  debt_principal: 'Principal de deuda', debt_interest: 'Interés de deuda', balance_adjustment: 'Ajuste de saldo',
};

/** Qué significados admite cada tipo de movimiento del libro (el tipo decide el efecto en saldos; esto, el análisis). */
export const KINDS_BY_TYPE: Record<string, FlowKind[]> = {
  income: ['income', 'refund', 'interest', 'debt_principal'],
  expense: ['expense', 'debt_principal', 'debt_interest', 'fee'],
  fee: ['fee'],
  transfer: ['transfer', 'contribution', 'withdrawal'],
  buy: ['investment_buy'],
  sell: ['investment_sell'],
  deposit: ['contribution'],
  withdrawal: ['withdrawal'],
  reward: ['dividend', 'interest'],
  adjustment: ['balance_adjustment'],
};

export function flowKindAllowed(type: string, kind: string | null | undefined): boolean {
  return kind == null || (KINDS_BY_TYPE[type] || []).includes(kind as FlowKind);
}

const LEGACY_REFUND = /devoluci|reembols/i;
const LEGACY_PRINCIPAL = /amortizaci/i;
const LEGACY_LOAN_IN = /pr[eé]stamo recibido|financiaci[oó]n recibida/i;

export interface ClassifiableMovement {
  type: string;
  category?: string | null;
  /** La cuenta del movimiento es de inversión (posiciones o bróker/exchange/monedero). */
  investAccount: boolean;
  /** La contrapartida (en traspasos) es de inversión. null si no hay contrapartida. */
  counterInvest?: boolean | null;
  /** Significado elegido por el usuario (si existe y es compatible con el tipo, manda). */
  flowKind?: string | null;
}

export interface Classification {
  kind: FlowKind;
  cls: FlowClass;
  /** explicit = lo eligió el usuario; type = se deduce del tipo; category = convención antigua por categoría. */
  source: 'explicit' | 'type' | 'category';
  /** Deducido de la categoría: conviene confirmarlo. */
  review: boolean;
}

function classOf(kind: FlowKind, investAccount: boolean): FlowClass {
  switch (kind) {
    case 'income': return 'income';
    case 'expense':
    case 'debt_interest': return 'expense';
    case 'refund': return 'refund';
    case 'transfer': return 'internal';
    case 'contribution':
    case 'withdrawal':
    case 'investment_buy':
    case 'investment_sell': return 'investment';
    case 'fee': return investAccount ? 'investment' : 'expense';
    case 'dividend':
    case 'interest': return 'investment_income';
    case 'debt_principal': return 'financing';
    case 'balance_adjustment': return 'adjustment';
    default: return 'internal';
  }
}

function kindFromType(move: ClassifiableMovement): { kind: FlowKind; source: Classification['source'] } {
  const category = move.category || '';
  switch (move.type) {
    case 'income':
      if (LEGACY_REFUND.test(category)) return { kind: 'refund', source: 'category' };
      if (LEGACY_LOAN_IN.test(category)) return { kind: 'debt_principal', source: 'category' };
      return { kind: 'income', source: 'type' };
    case 'expense':
      if (LEGACY_PRINCIPAL.test(category)) return { kind: 'debt_principal', source: 'category' };
      return { kind: 'expense', source: 'type' };
    case 'fee': return { kind: 'fee', source: 'type' };
    case 'buy': return { kind: 'investment_buy', source: 'type' };
    case 'sell': return { kind: 'investment_sell', source: 'type' };
    case 'deposit': return { kind: 'contribution', source: 'type' };
    case 'withdrawal': return { kind: 'withdrawal', source: 'type' };
    case 'reward': return { kind: /inter[eé]s/i.test(category) ? 'interest' : 'dividend', source: 'type' };
    case 'transfer':
      if (move.counterInvest != null && move.counterInvest !== move.investAccount) return { kind: move.investAccount ? 'withdrawal' : 'contribution', source: 'type' };
      return { kind: 'transfer', source: 'type' };
    case 'adjustment': return { kind: 'balance_adjustment', source: 'type' };
    default: return { kind: 'transfer', source: 'type' };
  }
}

export function classify(move: ClassifiableMovement): Classification {
  if (move.flowKind && flowKindAllowed(move.type, move.flowKind)) {
    const kind = move.flowKind as FlowKind;
    // Un traspaso elegido como aportación o retirada solo es inversión si cruza entre dinero e inversión.
    return { kind, cls: classOf(kind, move.investAccount), source: 'explicit', review: false };
  }
  const { kind, source } = kindFromType(move);
  return { kind, cls: classOf(kind, move.investAccount), source, review: source === 'category' };
}

/** Compatibilidad: solo la clase (lo que usan los resúmenes). */
export function classifyMovement(move: ClassifiableMovement): FlowClass {
  return classify(move).cls;
}

/** ¿Cuenta como consumo o renta ordinaria? Solo gasto, ingreso y devolución (que resta del gasto). */
export function isOrdinary(cls: FlowClass): boolean {
  return cls === 'income' || cls === 'expense' || cls === 'refund';
}
