/**
 * MACROFASE 05 (H) — Resúmenes periódicos. Solo para quien los eligió (semanal, mensual o anual; apagados por defecto).
 * Uno por periodo cerrado (índice único parcial de los programados): una pasada repetida no duplica. La IA solo
 * redacta si el usuario lo activó y dio su permiso; si no, el resumen es el determinista. SUMMARIES_DISABLED=true lo apaga.
 */
import mongoose from 'mongoose';
import { AiSettings } from '../../models/AiAccess.js';
import { ReportSnapshot } from '../../models/AiAuto.js';
import { userToday } from '../../services/wealth.js';
import { AiError } from '../errors.js';
import { aiGateway } from '../runtime.js';
import { generateReport, storeReport } from './runtime.js';
import { enrichSummary, type SummaryRunner } from './summary.js';
import { summariesSweep, type SummaryFrequency, type SummaryStore } from './sweep.js';
import { runJob } from '../../ops/jobs.js';
import { featureRuns } from '../../services/commerce.js';

export { dueReport, summariesSweep } from './sweep.js';

const SUMMARY_SCHEMA = { type: 'object' as const, properties: { text: { type: 'string' as const, maxLength: 480 } }, required: ['text'], additionalProperties: false };

/** Redacción con el gateway (tarea «summarize», función «summary»): consentimiento, cuotas y límites del gateway. */
export const gatewaySummaryRunner: SummaryRunner = async ({ userId, system, payload }) => {
  const gateway = aiGateway();
  if (gateway.mode() === 'off' || gateway.mode() === 'not-configured') throw new AiError('disabled');
  const result = await gateway.run({
    userId,
    feature: 'summary',
    task: 'summarize',
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
    schema: SUMMARY_SCHEMA,
    sensitivity: 'personal-financial',
    signal: AbortSignal.timeout(12_000),
    maxOutputTokens: 300,
  });
  const text = (result.structured as { text?: string } | undefined)?.text;
  return typeof text === 'string' ? text : null;
};

const oid = (id: string) => new mongoose.Types.ObjectId(id);

export const mongoSummaryStore: SummaryStore = {
  async users(limit) {
    const rows = await AiSettings.find({ 'summaries.frequency': { $in: ['weekly', 'monthly', 'annual'] } }).select('userId summaries').limit(limit).lean();
    const users = rows.map((row) => {
      const summaries = (row as { summaries?: { frequency?: SummaryFrequency; enrich?: boolean } }).summaries || {};
      return { userId: String(row.userId), frequency: summaries.frequency || 'off', enrich: summaries.enrich === true };
    });
    const allowed = await Promise.all(users.map((u) => featureRuns(u.userId, 'summaries.scheduled')));
    return users.filter((_, index) => allowed[index]);
  },
  today: userToday,
  async exists(userId, kind, from) {
    return Boolean(await ReportSnapshot.exists({ userId: oid(userId), kind, from, origin: 'scheduled' }));
  },
  generate: (userId, kind, params) => generateReport(userId, kind, params),
  store: (userId, content) => storeReport(userId, content, 'scheduled'),
  enrich: (userId, content) => enrichSummary(userId, content, gatewaySummaryRunner),
  async saveSummary(userId, id, summary) {
    // Solo el campo `summary` (redacción aparte); el contenido del informe conservado no se toca.
    await ReportSnapshot.updateOne({ _id: oid(id), userId: oid(userId) }, { $set: { summary } });
  },
};

export const SUMMARY_INTERVAL_MS = 3 * 60 * 60_000;

export function startSummaryLoop(): void {
  if (process.env.SUMMARIES_DISABLED === 'true') return;
  // MACROFASE 06 (G): sin solapes (runJob) y con prioridad baja.
  const tick = () => void runJob('resumenes', () => summariesSweep(mongoSummaryStore)
    .then((out) => { if (out.created || out.errors) console.log(`resúmenes: ${out.created} nuevos, ${out.existing} ya hechos, ${out.enriched} redactados con IA, ${out.errors} errores`); }), { priority: 'low', intervalMs: SUMMARY_INTERVAL_MS });
  const timer = setInterval(tick, SUMMARY_INTERVAL_MS);
  timer.unref?.();
  setTimeout(tick, 180_000).unref?.();
}
