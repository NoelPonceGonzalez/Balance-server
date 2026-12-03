/**
 * MACROFASE 05 (H) — Pasada de resúmenes periódicos, sin dependencias de base de datos ni del gateway (se prueba con
 * un almacén en memoria). La versión con MongoDB y el gateway está en scheduled.ts.
 */
import type { PeriodParams, ReportKind } from './period.js';
import { resolvePeriod } from './period.js';
import type { SummaryResult } from './summary.js';
import type { ReportContent } from './types.js';

export type SummaryFrequency = 'off' | 'weekly' | 'monthly' | 'annual';

/** El último periodo cerrado para cada frecuencia (nunca uno en curso). */
export function dueReport(frequency: SummaryFrequency, today: string): { kind: ReportKind; params: PeriodParams } | null {
  if (frequency === 'weekly') return { kind: 'weekly', params: {} };
  if (frequency === 'monthly') return { kind: 'monthly', params: {} };
  if (frequency === 'annual') return { kind: 'annual', params: { year: String(Number(today.slice(0, 4)) - 1) } };
  return null;
}

export interface SummaryUser {
  userId: string;
  frequency: SummaryFrequency;
  enrich: boolean;
}

export interface SummaryStore {
  users(limit: number): Promise<SummaryUser[]>;
  today(userId: string): Promise<string>;
  exists(userId: string, kind: ReportKind, from: string): Promise<boolean>;
  generate(userId: string, kind: ReportKind, params: PeriodParams): Promise<ReportContent>;
  store(userId: string, content: ReportContent): Promise<{ id: string; created: boolean }>;
  enrich(userId: string, content: ReportContent): Promise<SummaryResult>;
  saveSummary(userId: string, id: string, summary: SummaryResult & { at: string }): Promise<void>;
}

export interface SummarySweep {
  users: number;
  created: number;
  existing: number;
  enriched: number;
  errors: number;
}

export async function summariesSweep(store: SummaryStore, limit = 500): Promise<SummarySweep> {
  const out: SummarySweep = { users: 0, created: 0, existing: 0, enriched: 0, errors: 0 };
  for (const user of await store.users(limit)) {
    out.users += 1;
    try {
      const today = await store.today(user.userId);
      const due = dueReport(user.frequency, today);
      if (!due) continue;
      const period = resolvePeriod(due.kind, due.params, today);
      if (await store.exists(user.userId, due.kind, period.from)) { out.existing += 1; continue; }
      const content = await store.generate(user.userId, due.kind, due.params);
      const saved = await store.store(user.userId, content);
      if (!saved.created) { out.existing += 1; continue; }
      out.created += 1;
      if (user.enrich) {
        const summary = await store.enrich(user.userId, content);
        if (summary.enriched) out.enriched += 1;
        await store.saveSummary(user.userId, saved.id, { ...summary, at: new Date().toISOString() });
      }
    } catch {
      out.errors += 1;
    }
  }
  return out;
}
