/**
 * MACROFASE 04 (B) — Contexto financiero para la inteligencia. Tipos compartidos por las herramientas.
 *
 * Las herramientas no calculan nada financiero nuevo: leen los contratos ya validados (financialContext) y los
 * presentan con su fecha, su calidad, su origen y lo que falta. La IA nunca es fuente de verdad: solo ve esto.
 */
import type { FinancialContext } from '../../services/financial-context.js';
import type { Basis, Quality } from '../../domain/context-index.js';
import type { Origin } from '../../domain/contracts.js';
import type { AiToolSpec } from '../types.js';

export type FactUnit = 'EUR' | '%' | 'count' | 'months' | 'days' | 'date' | 'text';

/** Una cifra presentable. `value` null = no se sabe (nunca cero inventado). Los % ya van multiplicados por 100. */
export interface Fact {
  label: string;
  value: number | string | null;
  unit: FactUnit;
}

export interface ToolResult {
  tool: string;
  title: string;
  asOf: string;
  currency: 'EUR';
  quality: Quality;
  basis: Basis;
  origin: Origin[];
  unknowns: string[];
  facts: Fact[];
  /** Filas adicionales (listas cortas, ya saneadas). */
  rows?: Record<string, number | string | boolean | null>[];
  /** true en simulaciones: nada se apunta ni cambia. */
  simulation?: boolean;
  note?: string;
}

export interface LoadOptions {
  /** Mes YYYY-MM para gasto, ingresos, ahorro y presupuestos (por defecto, el actual). */
  month?: string | null;
}

/** De dónde salen los datos. En producción, los servicios; en pruebas, un fixture. Nunca recibe un id del modelo. */
export interface FinanceSource {
  load(userId: string, options?: LoadOptions): Promise<FinancialContext>;
}

/** Lo que el servidor decide (nunca el modelo): de quién son los datos y qué permite el usuario. */
export interface ToolContext {
  userId: string;
  includeShared: boolean;
  source: FinanceSource;
}

export interface ToolDefinition {
  spec: AiToolSpec;
  /** Áreas del índice que cubre (para la calidad y el selector). */
  areas: string[];
  run(ctx: ToolContext, args: Record<string, unknown>, cache: SnapshotCache): Promise<ToolResult>;
}

/** Una carga por mes y por ejecución: varias herramientas en la misma respuesta no repiten consultas. */
export class SnapshotCache {
  private byMonth = new Map<string, Promise<FinancialContext>>();
  loads = 0;
  get(ctx: ToolContext, month?: string | null): Promise<FinancialContext> {
    const key = month || 'current';
    let hit = this.byMonth.get(key);
    if (!hit) {
      this.loads += 1;
      hit = ctx.source.load(ctx.userId, { month: month || null });
      this.byMonth.set(key, hit);
      hit.catch(() => this.byMonth.delete(key));
    }
    return hit;
  }
}

export type { FinancialContext };
