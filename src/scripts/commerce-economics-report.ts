/**
 * MACROFASE 08 (O) — Informe del modelo de rentabilidad en Markdown, generado desde commerce/economics.ts (no se
 * escriben cifras a mano). Sin red, sin base de datos y sin llamadas de pago.
 *   node --experimental-strip-types --import ../client/scripts/ts-register.mjs src/scripts/commerce-economics-report.ts > informe.md
 */
import { ASSUMPTIONS, BASE_PRICES, CONVERSIONS, PRICE_GRID, USER_STEPS, aiCostPerIntelligenceUsd, infrastructureReference, scenario, sensitivity, type ScenarioResult } from '../commerce/economics.js';

const eur = (v: number) => `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0, useGrouping: 'always' as unknown as boolean }).format(Math.round(v)).replace('-', '−')} €`;
const eur2 = (v: number) => `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always' as unknown as boolean }).format(v)} €`;
const pct = (v: number) => `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 }).format(v * 100)} %`;
const int = (v: number) => new Intl.NumberFormat('es-ES', { useGrouping: 'always' as unknown as boolean }).format(v);
const out: string[] = [];
const p = (line = '') => out.push(line);

p('### Supuestos (commerce/economics.ts, provisionales)');
p();
p(`- Activos sobre registrados: ${pct(ASSUMPTIONS.activeRate)}. De pago: Plus ${pct(ASSUMPTIONS.plusShare)}, Intelligence ${pct(1 - ASSUMPTIONS.plusShare)}.`);
p(`- Pago anual: ${pct(ASSUMPTIONS.annualShare)} de los suscriptores, que pagan ${ASSUMPTIONS.annualMonthsPaid} meses por 12.`);
p(`- IVA ${pct(ASSUMPTIONS.vatRate)} incluido en el precio. Cambio ${ASSUMPTIONS.usdToEur} €/$.`);
p(`- Canales: ${ASSUMPTIONS.channels.map((c) => `${c.key} ${pct(c.share)} (comisión ${pct(c.storePct)})`).join(', ')}. Web: ${pct(ASSUMPTIONS.webPct)} + ${eur2(ASSUMPTIONS.webFixedEur)} por cobro + ${pct(ASSUMPTIONS.webBillingPct)} de facturación (tarifas públicas de Stripe en el EEE, 2026-12-03).`);
p(`- Reembolsos ${pct(ASSUMPTIONS.refundRate)}. IA: intensidad «${ASSUMPTIONS.aiIntensity}», tope ${ASSUMPTIONS.aiCapUsd} $ por usuario y mes → coste medio ${aiCostPerIntelligenceUsd(ASSUMPTIONS).toFixed(2)} $ por usuario Intelligence.`);
p(`- Infraestructura variable ${eur2(ASSUMPTIONS.infraPerActiveEur)} por activo; almacenamiento ${ASSUMPTIONS.storageMbPerUser} MB por usuario a ${eur2(ASSUMPTIONS.storageEurPerGb)}/GB; soporte ${ASSUMPTIONS.supportMinutesPaying} min/mes por usuario de pago y ${ASSUMPTIONS.supportMinutesFree} min por gratuito a ${eur(ASSUMPTIONS.supportEurPerHour)}/h.`);
p(`- Fijos al mes: ${ASSUMPTIONS.fixed.map((f) => `${f.label} ${eur2(f.eur)}${f.known ? ' (conocido)' : ' (estimado)'}`).join('; ')}. Datos de mercado con licencia: ${eur(ASSUMPTIONS.marketDataEur)} (estimación, B045). Escalones de infraestructura: ${ASSUMPTIONS.infraSteps.map((s) => `>${int(s.above)} activos ×${s.factor}`).join(', ')}.`);
p();

const head = '| Registrados | Conversión | Activos | De pago (Plus/Intel.) | Ingreso bruto | Ingreso neto | IA | Contribución | Fijos | Resultado | Equilibrio (de pago) |';
const sep = '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|';
const row = (r: ScenarioResult, conversion: number) => `| ${int(r.registered)} | ${pct(conversion)} | ${int(r.active)} | ${int(r.paying)} (${int(r.plus)}/${int(r.intelligence)}) | ${eur(r.grossEur)} | ${eur(r.netRevenueEur)} | ${eur(r.cogsEur.ai)} | ${eur(r.contributionEur)} | ${eur(r.fixedEur)} | **${eur(r.operatingEur)}** | ${r.breakEvenPaying == null ? '—' : int(r.breakEvenPaying)} |`;

p(`### Escenarios mensuales con los precios base (Plus ${eur2(BASE_PRICES.plus)}, Intelligence ${eur2(BASE_PRICES.intelligence)})`);
p();
p(head);
p(sep);
for (const users of USER_STEPS) for (const conversion of CONVERSIONS) p(row(scenario(users, conversion), conversion));
p();

p('### Rejilla de precios (5.000 registrados, 5 % de conversión)');
p();
p('| Plus \\ Intelligence | ' + PRICE_GRID.intelligence.map((v) => eur2(v)).join(' | ') + ' |');
p('|---|' + PRICE_GRID.intelligence.map(() => '---:').join('|') + '|');
for (const plus of PRICE_GRID.plus) {
  p(`| ${eur2(plus)} | ` + PRICE_GRID.intelligence.map((intel) => eur(scenario(5_000, 0.05, { plus, intelligence: intel }).operatingEur)).join(' | ') + ' |');
}
p();
p('Cada celda: resultado mensual (contribución menos fijos).');
p();

p('### Margen por usuario de pago y mes (precios base, 5.000 registrados, 5 %)');
p();
const base = scenario(5_000, 0.05);
p(`- Plus: ${eur2(base.marginByPlan.plus)} de margen por usuario (ingreso neto de IVA, comisiones y reembolsos, menos soporte).`);
p(`- Intelligence: ${eur2(base.marginByPlan.intelligence)} (además, menos el coste de IA con tope).`);
p(`- Coste total por usuario activo: ${eur2(base.costPerActiveEur)}; por usuario de pago: ${eur2(base.costPerPayingEur)}.`);
p();

p('### Sensibilidad (5.000 registrados, 5 %)');
p();
const sens = sensitivity();
p('| Caso | Ingreso neto | Contribución | Resultado | Diferencia con la base |');
p('|---|---:|---:|---:|---:|');
p(`| Base | ${eur(sens.base.netRevenueEur)} | ${eur(sens.base.contributionEur)} | ${eur(sens.base.operatingEur)} | — |`);
for (const c of sens.cases) p(`| ${c.label} | ${eur(c.result.netRevenueEur)} | ${eur(c.result.contributionEur)} | ${eur(c.result.operatingEur)} | ${eur(c.result.operatingEur - sens.base.operatingEur)} |`);
p();

p('### Referencia para M06.1 (mismo escenario, cambiando solo la infraestructura fija)');
p();
const refs = infrastructureReference(5_000, 0.05, [
  { label: 'Actual estimado (EC2 + Atlas + Vercel Pro)', infraEur: 7 + 28 + 18.4, note: 'EC2 conocido; Atlas y Vercel estimados' },
  { label: 'Supabase Pro (25 $) + Vercel Pro (20 $)', infraEur: (25 + 20) * 0.92, note: 'precios públicos 2026-12-03; sin migración' },
  { label: 'Atlas Flex (hasta 30 $) + EC2 + Vercel Pro', infraEur: 30 * 0.92 + 7 + 18.4, note: 'Flex con techo' },
  { label: 'Atlas M10 (≈57 $) + EC2 + Vercel Pro', infraEur: 57 * 0.92 + 7 + 18.4, note: 'clúster dedicado mínimo' },
]);
p('| Opción | Fijo de infraestructura | Resultado mensual | Nota |');
p('|---|---:|---:|---|');
for (const r of refs) p(`| ${r.label} | ${eur2(r.infraEur)} | ${eur(r.result.operatingEur)} | ${r.note} |`);
p();
p('Estas cifras son un modelo con supuestos, no una previsión. Se recalculan, sin red ni base de datos, con `node --experimental-strip-types --import ../client/scripts/ts-register.mjs src/scripts/commerce-economics-report.ts`.');

console.log(out.join('\n'));
