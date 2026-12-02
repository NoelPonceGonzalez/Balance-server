/**
 * Bloque D — Contexto financiero del usuario para las etapas futuras (Balance Intelligence). No hay IA aquí ni un
 * endpoint genérico: es una función de servidor que reúne los contratos ya existentes (Wealth, Investments, Personal
 * Finance) con su fecha de referencia, moneda, cobertura, origen y lo que falta. Cada cifra conserva su contrato:
 * una ausencia sigue siendo null y una estimación sigue marcada como estimación. Siempre del usuario autenticado.
 */
import type { ContractMeta, Coverage } from '../domain/contracts.js';
import { investmentsContract } from './investments.js';
import { calendar, financeOverview } from './personal-finance.js';
import { userToday, wealthContract } from './wealth.js';

export interface FinancialContext {
  meta: ContractMeta;
  wealth: Awaited<ReturnType<typeof wealthContract>>;
  investments: Awaited<ReturnType<typeof investmentsContract>>;
  month: Awaited<ReturnType<typeof financeOverview>>;
  commitments: Awaited<ReturnType<typeof calendar>>;
  /** Lo que falta en cualquiera de las partes, en una lista. */
  coverage: Coverage;
}

export async function financialContext(userId: string, options: { includeExtras?: boolean; month?: string | null; horizonDays?: number } = {}): Promise<FinancialContext> {
  const today = await userToday(userId);
  const horizon = Math.min(93, Math.max(1, Math.round(options.horizonDays ?? 30)));
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + horizon * 86_400_000).toISOString().slice(0, 10);
  const [wealth, investments, month, commitments] = await Promise.all([
    wealthContract(userId, options.includeExtras === true),
    investmentsContract(userId),
    financeOverview(userId, options.month ?? null),
    calendar(userId, today, until),
  ]);
  const missing = [
    ...wealth.view.coverage.missing,
    ...(investments.totals.valueComplete ? [] : ['Inversiones: alguna posición sin valor actual']),
    ...(investments.totals.unrealizedEur == null ? ['Inversiones: alguna posición sin coste conocido'] : []),
    ...month.coverage.missing,
  ];
  return {
    meta: { scope: 'financial-context', asOf: today, currency: 'EUR' },
    wealth,
    investments,
    month,
    commitments,
    coverage: { complete: missing.length === 0, missing },
  };
}
