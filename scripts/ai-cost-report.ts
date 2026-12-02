/**
 * MACROFASE 04 (G) — Informe de costes de IA (markdown) con los precios del catálogo y los límites por defecto.
 * Uso (desde server/): node --experimental-strip-types --no-warnings --import ../client/scripts/ts-register.mjs scripts/ai-cost-report.ts [AAAA-MM-DD]
 * No llama a ningún proveedor: solo calcula.
 */
import { CATALOG_DATA, priceOn } from '../src/ai/catalog.ts';
import { DEFAULT_LIMITS } from '../src/ai/config.ts';
import { ACTIONS, costScenarios, PROFILES } from '../src/ai/cost-scenarios.ts';

const day = process.argv[2] || new Date().toISOString().slice(0, 10);
const { actions, rows } = costScenarios(CATALOG_DATA, day, DEFAULT_LIMITS);
const usd = (value: number, digits = 4) => `${value.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: digits })} $`;
const lines: string[] = [];
lines.push(`# Costes de IA — escenarios (${day})`, '');
lines.push('## Conocido: precios del catálogo usados', '');
lines.push('| Modelo | Proveedor | Escalón | Entrada $/M | Salida $/M | Fuente | Comprobado |', '|---|---|---|---|---|---|---|');
for (const model of CATALOG_DATA.filter((row) => row.provider !== 'mock')) {
  const price = priceOn(model, day);
  lines.push(`| ${model.key}${model.status === 'enabled' ? '' : ' (deshabilitado)'} | ${model.provider} | ${model.tier} | ${price?.input ?? '—'} | ${price?.output ?? '—'} | ${price?.source ?? '—'} | ${price?.checkedAt ?? '—'} |`);
}
lines.push('', '## Hipótesis: tokens por acción y modelo elegido por el enrutador', '');
lines.push('| Acción | Llamadas | Tokens entrada | Tokens salida | Modelo | Coste por acción |', '|---|---|---|---|---|---|');
for (const row of actions) {
  const calls = ACTIONS[row.action];
  lines.push(`| ${row.action} | ${calls.length} | ${calls.reduce((s, c) => s + c.input, 0)} | ${calls.reduce((s, c) => s + c.output, 0)} | ${row.models.join(', ')} | ${usd(row.micro / 1e6, 6)} |`);
}
lines.push('', '## Hipótesis: perfiles de uso (acciones al mes por usuario)', '');
lines.push('| Perfil | Preguntas | Explicaciones | Avisos redactados |', '|---|---|---|---|');
for (const profile of PROFILES) lines.push(`| ${profile.label} | ${profile.perMonth.question} | ${profile.perMonth.explain} | ${profile.perMonth.notice} |`);
lines.push('', `## Resultado (límites por defecto: ${DEFAULT_LIMITS.userMonthlyUsd} $/usuario/mes, ${DEFAULT_LIMITS.globalMonthlyUsd} $/mes global)`, '');
lines.push('| Usuarios | Perfil | Demanda/mes | Por usuario | Con tope por usuario | Con topes por usuario y global | Atendido | Límite que actúa |', '|---|---|---|---|---|---|---|---|');
for (const row of rows) {
  const label = PROFILES.find((profile) => profile.key === row.profile)?.label;
  lines.push(`| ${row.users.toLocaleString('es-ES')} | ${label} | ${usd(row.demandUsd, 2)} | ${usd(row.perUserDemandUsd)} | ${usd(row.userCappedUsd, 2)} | ${usd(row.cappedUsd, 2)} | ${(Math.round(row.served * 1000) / 10).toLocaleString('es-ES')} % | ${row.limitedBy} |`);
}
console.log(lines.join('\n'));
