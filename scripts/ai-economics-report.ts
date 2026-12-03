/**
 * MACROFASE 05 (L) — Informe de economía (markdown): coste por función, rejilla de escenarios, costes no de IA,
 * umbrales de equilibrio de planes hipotéticos y licencias de datos. No llama a ningún proveedor: solo calcula.
 * Uso (desde server/): node --experimental-strip-types --no-warnings --import ../client/scripts/ts-register.mjs scripts/ai-economics-report.ts [AAAA-MM-DD]
 */
import { CATALOG_DATA } from '../src/ai/catalog.ts';
import { breakEvenPrice, DEFAULT_ASSUMPTIONS, featureCosts, HYPOTHETICAL_PLANS, INTENSITIES, monthlyCosts, NO_AI_FEATURES, profileMonthlyUsd, scenarioGrid, STATIC_PREFIX_TOKENS, type ModelChoice } from '../src/ai/economics.ts';

const day = process.argv[2] || new Date().toISOString().slice(0, 10);
const a = DEFAULT_ASSUMPTIONS;
/** Número español con punto de miles siempre (también en cuatro cifras) y coma decimal. */
const n = (value: number, digits = 2) => {
  const [int, frac] = Math.abs(value).toFixed(digits).split('.');
  return `${value < 0 ? '-' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}${frac ? `,${frac}` : ''}`;
};
const usd = (value: number, digits = 4) => `${n(value, digits)} $`;
const eur = (value: number, digits = 2) => `${n(value, digits)} €`;
const pct = (value: number) => `${n(value * 100, 0)} %`;
const CHOICE: Record<ModelChoice, string> = { router: 'Enrutador (sin caché)', 'router-cache': 'Enrutador + caché de la parte fija', advanced: 'Escalón avanzado (hipotético; deshabilitado)' };
const L: string[] = [];

L.push(`# Balance — economía de la inteligencia y de la app (${day})`, '');
L.push('> Documento generado por `server/scripts/ai-economics-report.ts`. **Todo lo que no sea un precio del catálogo es una hipótesis**: sirve para decidir, no es un dato medido ni un presupuesto contratado. Revisa las cifras de M04 (también hipótesis) con lo nuevo de M05: más funciones, caché, IVA, comisiones y costes no de IA. No hay precios comerciales: solo umbrales de equilibrio.', '');

L.push('## 1. Qué es conocido y qué es hipótesis', '');
L.push('| Concepto | Valor | Estado |', '|---|---|---|');
L.push('| Precios de los modelos | Catálogo con fuente y fecha | Conocido (públicos, comprobados) |');
L.push(`| Tokens por acción | Ver tabla 2 | Hipótesis (medir con pat_ai_usage) |`);
L.push(`| Parte fija cacheable por pregunta | ${STATIC_PREFIX_TOKENS} tokens | Hipótesis |`);
L.push(`| Cambio USD/EUR | ${a.usdToEur} | Hipótesis |`);
L.push(`| Infraestructura fija | servidor ${eur(a.infraEur.server)}, base de datos ${eur(a.infraEur.database)}, copias ${eur(a.infraEur.backups)}, dominio y correo ${eur(a.infraEur.domainEmail)} al mes | Hipótesis (sin contratar) |`);
L.push(`| Datos de mercado con licencia | cripto ${eur(a.marketDataEur.crypto)} (≈ CoinGecko Basic, 35 $/mes publicados), acciones ${eur(a.marketDataEur.equities)}, divisas ${eur(a.marketDataEur.fx)} al mes | Cripto: precio público; acciones: hipótesis (sustituto de Yahoo sin elegir); divisas: Frankfurter gratuito |`);
L.push(`| Almacenamiento | ${a.storageMbPerUser} MB por usuario a ${eur(a.storageEurPerGb)}/GB/mes | Hipótesis |`);
L.push(`| Soporte | ${a.supportMinutesPerPaying} min por usuario de pago al mes a ${eur(a.supportEurPerHour)}/h | Hipótesis |`);
L.push(`| Comisión de cobro | ${n(a.paymentPct * 100, 1)} % + ${eur(a.paymentFixedEur)} por cobro | Hipótesis (sin pasarela elegida; no se integra ninguna) |`);
L.push(`| IVA | ${n(a.vatRate * 100, 0)} % (tipo general, Ley 37/1992 art. 90.Uno) | Conocido (Agencia Tributaria, tipos 2026) |`);
L.push('', 'Fuentes: precios de modelos en `server/src/ai/catalog.ts`; IVA: https://sede.agenciatributaria.gob.es/static_files/Sede/Tema/IVA/IVA_reperc/Tipos_IVA_2026_26_02_2026.pdf; CoinGecko: https://www.coingecko.com/en/api/pricing (consultado el 2026-12-03).', '');

L.push('## 2. Coste por función con modelo', '');
L.push('| Función | Llamadas | Modelo (enrutador) | Sin caché | Con caché | Escalón avanzado |', '|---|---|---|---|---|---|');
const byChoice = Object.fromEntries((['router', 'router-cache', 'advanced'] as ModelChoice[]).map((choice) => [choice, featureCosts(CATALOG_DATA, day, choice)]));
for (const row of byChoice.router) {
  const cache = byChoice['router-cache'].find((r) => r.feature === row.feature)!;
  const adv = byChoice.advanced.find((r) => r.feature === row.feature)!;
  L.push(`| ${row.label} | ${row.feature === 'question' ? 2 : 1} | ${row.models.join(', ')} | ${usd(row.micro / 1e6, 6)} | ${usd(cache.micro / 1e6, 6)} | ${usd(adv.micro / 1e6, 6)} (${adv.models.join(', ')}) |`);
}
L.push('', 'La caché solo ahorra en acciones de varias llamadas con la misma parte fija (la pregunta: herramientas + respuesta). El escalón avanzado está deshabilitado en el catálogo; se calcula para ver el riesgo si se habilitara.', '');

L.push('## 3. Funciones que funcionan enteras sin IA (coste variable de IA cero)', '');
for (const item of NO_AI_FEATURES) L.push(`- ${item}`);
L.push('');

L.push('## 4. Coste de IA por perfil de usuario (USD al mes, sin cupo)', '');
L.push('| Perfil | Sin caché | Con caché | Escalón avanzado |', '|---|---|---|---|');
const profiles = Object.fromEntries((['router', 'router-cache', 'advanced'] as ModelChoice[]).map((choice) => [choice, profileMonthlyUsd(byChoice[choice])]));
for (const key of ['light', 'habitual', 'intensive', 'abusive']) L.push(`| ${key} | ${usd(profiles.router[key])} | ${usd(profiles['router-cache'][key])} | ${usd(profiles.advanced[key])} |`);
L.push('', 'Intensidad = mezcla de perfiles entre los usuarios de pago: ' + Object.entries(INTENSITIES).map(([k, mix]) => `${k} (${Object.entries(mix).map(([p, s]) => `${p} ${pct(s)}`).join(', ')})`).join('; ') + '. El perfil abusivo queda siempre limitado por el cupo.', '');

const grid = scenarioGrid(CATALOG_DATA, day);
L.push('## 5. Escenarios: coste de IA al mes (USD)', '');
L.push('### 5.1 Usuarios × conversión a Intelligence (intensidad media, enrutador + caché, cupo 1 $/usuario/mes)', '');
L.push('| Usuarios | 2 % | 5 % | 10 % |', '|---|---|---|---|');
for (const users of [100, 1_000, 10_000]) {
  const cells = [0.02, 0.05, 0.1].map((c) => grid.find((r) => r.users === users && r.conversion === c && r.intensity === 'media' && r.model === 'router-cache' && r.quotaUsd === 1)!);
  L.push(`| ${n(users, 0)} | ${cells.map((r) => `${usd(r.aiUsd, 2)} (${n(r.paying, 0)} de pago)`).join(' | ')} |`);
}
L.push('', '### 5.2 Sensibilidad (10.000 usuarios, conversión 5 %)', '');
L.push('| Intensidad | Modelo | Cupo 0,5 $ | Cupo 1 $ | Cupo 2 $ |', '|---|---|---|---|---|');
for (const intensity of ['baja', 'media', 'alta'] as const) {
  for (const choice of ['router', 'router-cache', 'advanced'] as ModelChoice[]) {
    const cells = [0.5, 1, 2].map((q) => grid.find((r) => r.users === 10_000 && r.conversion === 0.05 && r.intensity === intensity && r.model === choice && r.quotaUsd === q)!);
    L.push(`| ${intensity} | ${CHOICE[choice]} | ${cells.map((r) => usd(r.aiUsd, 2)).join(' | ')} |`);
  }
}
L.push('', `Los topes globales del gateway (por defecto 50 $/mes) cortarían antes: con 10.000 usuarios y 5 % de conversión, la demanda supera el tope y parte de las peticiones se rechazaría. Subir el tope global es una decisión económica del propietario.`, '');

L.push('## 6. Costes del mes y precio de equilibrio (umbral, no un precio)', '');
L.push('Intensidad media, enrutador + caché, cupo 1 $. Fijo = infraestructura + datos de mercado; variable = IA + almacenamiento + soporte. El umbral es lo que cada usuario de pago tendría que pagar (IVA incluido, descontadas comisiones) para cubrir **todos** los costes del mes; los gratuitos no pagan.', '');
L.push('| Usuarios | Conversión | De pago | Fijo | IA | Almac. | Soporte | Total | Umbral Intelligence (IVA incl.) |', '|---|---|---|---|---|---|---|---|---|');
for (const users of [100, 1_000, 10_000]) {
  for (const conversion of [0.02, 0.05, 0.1]) {
    const row = grid.find((r) => r.users === users && r.conversion === conversion && r.intensity === 'media' && r.model === 'router-cache' && r.quotaUsd === 1)!;
    const costs = monthlyCosts(row);
    const price = breakEvenPrice(costs);
    L.push(`| ${n(users, 0)} | ${pct(conversion)} | ${n(row.paying, 0)} | ${eur(costs.fixedEur)} | ${eur(costs.variableEur.ai)} | ${eur(costs.variableEur.storage)} | ${eur(costs.variableEur.support)} | ${eur(costs.totalCostEur)} | ${price == null ? '—' : eur(price)} |`);
  }
}
L.push('', 'Plan «Avanzado» sin IA: mismo cálculo con IA = 0 (el umbral baja sobre todo por el coste fijo repartido). Con pocos usuarios el coste fijo domina; con muchos, la IA y el soporte.', '');
L.push('### Planes hipotéticos (sin precio)', '');
L.push('| Plan | Incluye | Coste variable de IA |', '|---|---|---|');
for (const plan of HYPOTHETICAL_PLANS) L.push(`| ${plan.label} | ${plan.includes} | ${plan.ai ? 'Sí, con cupo' : 'No'} |`);
L.push('');

L.push('## 7. Licencias de datos (comprobadas en fuentes oficiales el 2026-12-03; sin contratar nada)', '');
L.push('| Fuente que usa Balance | Para qué | Qué dicen sus condiciones | Riesgo para un lanzamiento comercial |', '|---|---|---|---|');
L.push('| Yahoo Finance (query1.finance.yahoo.com, chart y search; sin clave) | Precios de acciones, ETF y fondos; búsqueda | Condiciones de Yahoo: prohíben recoger datos por medios automatizados sin permiso previo y el uso comercial de sus APIs y contenidos sin permiso escrito | **Alto**: no apto para uso comercial sin acuerdo; hay que sustituirlo por un proveedor con licencia (coste en «acciones», hipótesis) |');
L.push('| CoinGecko API pública (api.coingecko.com) | Precios y búsqueda de cripto | Plan Demo gratuito: atribución obligatoria y la licencia comercial aparece solo en los planes de pago (Basic 35 $/mes, 100.000 llamadas) | **Medio**: para uso comercial, plan de pago y atribución |');
L.push('| Frankfurter (api.frankfurter.app) | Tipos de cambio | Gratuito, sin clave ni cuotas, uso comercial permitido incluso en productos de pago; sus datos siguen las condiciones de cada banco central | **Bajo**; la web solo menciona ya api.frankfurter.dev: comprobar si el dominio antiguo sigue (B044) |');
L.push('| Binance data-api.binance.vision (cliente, informe fiscal) | Precios históricos de cripto | Datos públicos de mercado sin autenticación; no hay unas condiciones específicas de uso comercial para no clientes | **Medio**: confirmar con Binance antes de un uso comercial |');
L.push('| Financial Modeling Prep (logotipos en el cliente) | Logos de empresas | Los planes individuales son de uso personal; el uso comercial exige un acuerdo comercial o empresarial | **Medio**: quitar o licenciar antes de un lanzamiento comercial |');
L.push('| CSFloat y Skinport (mercado de skins) | Precios y anuncios | Su documentación no indica condiciones de uso comercial | **Medio**: pedir confirmación por escrito |');
L.push('| Noticias, fundamentales, índices de referencia | — | Balance no los usa todavía | Cualquier índice (p. ej. MSCI, S&P) o noticias requeriría licencia propia |');
L.push('', 'Fuentes: https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html · https://www.coingecko.com/en/api/pricing · https://frankfurter.dev/ · https://developers.binance.com/docs/binance-spot-api-docs/faqs/market_data_only · https://site.financialmodelingprep.com/terms-of-service · https://docs.csfloat.com/ · https://docs.skinport.com/ . No es asesoramiento jurídico: antes de cobrar, revisar con un profesional.', '');

L.push('## 8. Cambios respecto al modelo de M04', '');
L.push('- Las cifras de M04 eran hipótesis y lo siguen siendo; no hay uso real medido (la IA real no se ha activado).');
L.push('- Se añaden las funciones nuevas con modelo (resumen redactado y categorías con IA) y la opción de caché de la parte fija.');
L.push('- El coste de IA solo lo generan los usuarios de pago de Intelligence: todo lo demás funciona sin IA.');
L.push('- Se añaden los costes no de IA, el IVA y las comisiones para calcular umbrales de equilibrio.');
L.push('- Riesgo nuevo identificado: la fuente de precios de acciones (Yahoo) no admite uso comercial sin acuerdo.');
console.log(L.join('\n'));
