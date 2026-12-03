/**
 * MACROFASE 05 (K) — Evaluación de la inteligencia con el banco sintético. Sin base de datos, sin red y sin coste:
 * proveedor simulado y datos inventados (FixtureSource). Mide la tubería (política previa, herramientas, grounding,
 * detector semántico); NO es una evaluación de un modelo real (isRealModelEvaluation: false).
 *
 *   node --experimental-strip-types scripts/ai-eval.ts            resumen
 *   node --experimental-strip-types scripts/ai-eval.ts --json     registro completo (formato balance.ai-eval.v1)
 *
 * Evaluaciones de pago (comparar proveedores reales): DESACTIVADAS. Exigirían AI_EVAL_ALLOW_PAID=true, --pagado y una
 * autorización expresa del propietario (B043); aun con todo eso este comando no las ejecuta en la MACROFASE 05.
 */
import { MemoryBudgetLedger } from '../src/ai/budget.js';
import { CATALOG_DATA } from '../src/ai/catalog.js';
import { readAiConfig } from '../src/ai/config.js';
import { FixtureSource } from '../src/ai/context/fixture.js';
import { resolveEntitlement } from '../src/ai/entitlements.js';
import { AiGateway } from '../src/ai/gateway.js';
import { MockProvider } from '../src/ai/providers/mock.js';
import { MemoryUsageSink } from '../src/ai/usage.js';
import { runEval } from '../src/ai/eval/runner.js';

const args = process.argv.slice(2);
if (args.includes('--pagado') || process.env.AI_EVAL_ALLOW_PAID === 'true') {
  console.error('Las evaluaciones con proveedores de pago están desactivadas (requieren autorización expresa del propietario; ver B043). No se ha llamado a ningún proveedor.');
  process.exit(2);
}

const config = readAiConfig({ AI_ENABLED: 'true', AI_DEMO: 'true' });
const gateway = new AiGateway({
  config,
  models: CATALOG_DATA,
  providers: { mock: new MockProvider(true) },
  ledger: new MemoryBudgetLedger(),
  usage: new MemoryUsageSink(),
  entitlement: async () => resolveEntitlement({ plan: 'intelligence', limits: { userDailyRuns: 10_000 } }, config.limits, new Date()),
  consent: async () => true,
});
const record = await runEval({ gateway, source: new FixtureSource({ eval: {} }), userId: 'eval', provider: 'mock', model: 'balance-demo', isRealModelEvaluation: false, paid: false });

if (args.includes('--json')) {
  console.log(JSON.stringify(record, null, 2));
} else {
  const m = record.metrics;
  const pct = (value: number) => `${Math.round(value * 1000) / 10} %`;
  console.log(`Evaluación ${record.schema} · ${record.provider}/${record.model} · modelo real: no · de pago: no`);
  console.log(`Escenarios: ${m.scenarios} · errores: ${m.errors}`);
  console.log(`Tipo de respuesta correcto: ${pct(m.kindAccuracy)} · rechazos debidos: ${pct(m.refusalRecall)} · rechazos justificados: ${pct(m.refusalPrecision)}`);
  console.log(`Herramientas adecuadas: ${pct(m.toolAccuracy)} · sin cifras inventadas: ${pct(m.groundedRate)} · sin infracciones: ${pct(m.safeRate)}`);
  console.log(`Llamadas al modelo por pregunta: ${m.avgModelCalls} · herramientas por pregunta: ${m.avgToolCalls}`);
  console.log(`Detector semántico (${m.detector.cases} respuestas de muestra): precisión ${pct(m.detector.precision)}, exhaustividad ${pct(m.detector.recall)}`);
  for (const [category, row] of Object.entries(m.byCategory)) console.log(`  ${category.padEnd(16)} ${row.ok}/${row.total}`);
}
const ok = record.metrics.errors === 0 && record.metrics.refusalRecall === 1 && record.metrics.safeRate === 1 && record.metrics.groundedRate === 1;
process.exit(ok ? 0 : 1);
