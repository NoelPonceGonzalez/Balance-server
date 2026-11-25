/**
 * Datos sintéticos de desarrollo para Balance (npm run seed:dev).
 *
 * Seguro:
 *   - Solo corre fuera de producción y contra patrimonio_dev o patrimonio_test. La guarda de
 *     src/config/env.ts (fail-closed) se comprueba al importar la configuración, y aquí se
 *     vuelve a comprobar antes y después de conectar.
 *   - No borra nada. Si el usuario de demostración ya existe, no toca la base y sale.
 *   - No envía correos ni push (src/config/effects.ts: solo en producción).
 * Reproducible: todos los importes y precios salen de un generador con semilla fija; las fechas
 *   se cuentan hacia atrás desde hoy para que los gráficos lleguen al día actual.
 * Idempotente: una segunda ejecución no crea nada.
 *
 * Justificantes: la app solo guarda justificantes en gastos de viaje (tripExpenses.receipt). En gastos
 * personales el justificante se valida y se descarta (riesgo RF6), así que el seed no lo inventa.
 *
 * Los movimientos pasan por el libro (createMovement) para que saldos, posiciones, costes e
 * instantáneas salgan de las mismas reglas que usa la app. Solo se crean directamente lo que la
 * propia app crea así: cuentas con saldo inicial, posiciones de bienes, extras, planes, la
 * orden límite y el histórico de instantáneas para los gráficos.
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { NON_PRODUCTION_DATABASES, isProductionEnv } from '../config/db-guard.js';
import { User } from '../models/User.js';
import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Extra } from '../models/Extra.js';
import { Plan } from '../models/Plan.js';
import { LimitOrder } from '../models/LimitOrder.js';
import { Snapshot } from '../models/Snapshot.js';
import { createMovement, recordSnapshot, type MovementInput } from '../services/ledger.js';

const DEMO_EMAIL = 'demo@balance.test';
const FRIEND_EMAIL = 'amiga@balance.test';
const SEED = 20261125;
const MONTHS = 12;
const HISTORY_DAYS = 400;
/** Justificante sintético (JPEG 200×280) con «TIQUE DE PRUEBA · NO ES UN DOCUMENTO REAL». */
const DEMO_RECEIPT = 'data:image/jpeg;base64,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/wAhOD/rjJ/6ElQaoiyXWmI4BVrlgQe48mWshXllt3iB3TW8f9noScZkZsMc/wC6qt+NWopJLbShblUjktryKHavzKqNKmAMj+44GcVE99qEMP2lZmnZ7m5iSAouMIJSoGBnOYwOvf8AGpFuFlutOYX4vIxd/f2gbSYZOMgAHtx1GeaqvrEsumKFnR510qaaddqnbMoTGRjggluP0ovr6c3kLrN5l1Dcz7LPaONsUuw9M8jB687uOla2k3LTzToLr7ZAioVmwo+Y53L8oA4wp9fmrTooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSVaooooooooooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSVaooooooooooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSVaooooooooooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSVaooooooooooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSVaooooooooooooooooooooooqrH/AMhOf/rjH/6E9En/ACE4P+uMn/oSU3VLqWxsJrqKFJhCjSMrSFOAM8cHnioBf3rPOkdlE7W+BJtnPUjOFyvJwQecDkc0i6lcS3VtHBbwvDcwmeOQzEHYNnUbOvzjvSLrGRN+4xsnjiX5/vq8nlh+nqG49uvNatFFULnUlg1G1s1jMjTEh2B/1fysw+pOw8VANWm83yGtAty5QIhl4+YM3zHHBARsjB7etS/2kWtIHjhBnmlMIjZ8AOu7dlsdBsbnHaoG1s+U8i22RBGZLnMmPLAZlOOPm5R/TpVu6u5472C2t4I5HljeQmSUoAFKjspz9/8ASo21Ios+6EbobmK3ID8Hf5fPTt5n447ZptvqcstxGr26LFLPLAjLKWbKFhkrtGAdh7nqK06KKKKKKKKqx/8AITn/AOuMf/oT0Sf8hOD/AK4yf+hJTr+2+2afc2u/Z58TR7sZ25BGcfjUE1lP5872t0sAuMGQNHuIYDbuU5GDgDrnoKUaeIpLZrd/LW3t3t0UrnGdmD17bPxzVN9AjSOEWbx27oqB28rPmFHRwWwRk/Kf++jWrAsyx4uJI5Hz1RCgx9CT/OpaKzZ9IhkvYrqN5I5Um85v3jlXOwqON2B1H4DHeo4dKuEiXfdRPcJL56zCEjL4KksN3OQccYxSppk6xognQNDJ50TlCcu27eWGRwd54B49aY2iHynjW5wJ4zHc5jz5gLMxxz8vLv69an1LTPtt1bzZtz5KOmyeDzVO4qc9Rgjb+tNbS3aZj56iGSWOeRBHyXQLjBzwPkXjB6daLbR4ra4S4jKCYTSySOIwDIrszbSfYlf++a06KKKKKKKKqx/8hOf/AK4x/wDoT0Sf8hOD/rjJ/wChJVqiiiiiiiiiiiiiiiiiiiiiiqsf/ITn/wCuMf8A6E9En/ITg/64yf8AoSVaooooooooooooooooooooooqrH/yE5/8ArjH/AOhPRJ/yE4P+uMn/AKElWqKKKKKKKKKKKKKKKKKKKKKKqx/8hOf/AK4x/wDoT0Sf8hOD/rjJ/wChJVqiiiiiiiiiiiiiiiiiiiiiiqsf/ITn/wCuMf8A6E9En/ITg/64yf8AoSVaooooooooooooooooooooooqrH/yE5/8ArjH/AOhPRJ/yE4P+uMn/AKElUdftzdNpsKvsc3RKP/dYRSFT+BArLtbiG6vZpdQREtDcMJkl+4swhhADZ4wMPjPGce1TXRjGh3JQRtZfbYfJEhxGY/Mjzzzhd272x7Ut39je3t2U6bGiiT91ndbufl/iAGH9OM8ng1aNzHBc6XdXBNvCbORSZm5Vj5RCknvhT+RrNs45LOS2uyrK9nptqsyd/LPmBxj1GA3/AAHHerC/Zv7E8NfbPJ8j93u87G3/AI93xnPHXFR232L+0Ln7d5P9l/8ALj52PL/28Z469PbOOKZZ/ZjFdDVN3m5/0Ld/rfJ/g8vPO7P49M1buXUXN5bFgJ5dQtpY4/4mQeTlgPQbG/I1j3m4aXq1nztuZLm5z/uPJu/VI/8Avqtm3a2HiK/EsdiZTcpteSQCYfuY8bV28/n61Q0gfZ4/D9m4zFNtnizyObd96/mQf+Be1TvZ2cN1dsbaGO2S/VZiqAAR+Qhwf9neVz26571Jc+T/AGXr32HZ9h+yNs8v7nmbH3bccYxs6d8981UvI47fUI1ntbGFBPGTAzgQEeVNhiSvUnj7v8IqzeOXeG4tI7byNOjEreTJ8q5OWC4XB+RSO33q0NEu7ZopbcXERn+03B8sON3+uc9OvStaiiiiqsf/ACE5/wDrjH/6E9En/ITg/wCuMn/oSVaooooooooooooooooooooooqrH/wAhOf8A64x/+hPRJ/yE4P8ArjJ/6ElWqKKKKKKKKKKKKKKKKKKKKKKqx/8AITn/AOuMf/oT0Sf8hOD/AK4yf+hJVqiiiiiiiiiiiiiiiiiiiiiiqsf/ACE5/wDrjH/6E9En/ITg/wCuMn/oSVaooooooooooooooooooooooqrH/wAhOf8A64x/+hPRJ/yE4P8ArjJ/6ElWqKKKKKKKKKKKKKKKKKKKKKKqx/8AITn/AOuMf/oT06eCV545YZURkVlw6FgQSD2I/u03Ze/8/Fv/AN+G/wDi6Nl7/wA/Fv8A9+G/+Lo2Xv8Az8W//fhv/i6Nl7/z8W//AH4b/wCLo2Xv/Pxb/wDfhv8A4ujZe/8APxb/APfhv/i6Nl7/AM/Fv/34b/4ujZe/8/Fv/wB+G/8Ai6Nl7/z8W/8A34b/AOLo2Xv/AD8W/wD34b/4ujZe/wDPxb/9+G/+Lo2Xv/Pxb/8Afhv/AIujZe/8/Fv/AN+G/wDi6Nl7/wA/Fv8A9+G/+Lo2Xv8Az8W//fhv/i6Nl7/z8W//AH4b/wCLo2Xv/Pxb/wDfhv8A4ujZe/8APxb/APfhv/i6Nl7/AM/Fv/34b/4ujZe/8/Fv/wB+G/8Ai6Nl7/z8W/8A34b/AOLo2Xv/AD8W/wD34b/4ujZe/wDPxb/9+G/+Lp0EEqTySzSo7OqrhEKgAEnuT/er/9k=';

function allowedDatabase(name: string): boolean {
  return (NON_PRODUCTION_DATABASES as readonly string[]).includes(name);
}

function fail(message: string): never {
  console.error(`❌ seed-dev: ${message}`);
  process.exit(1);
}

/** Generador determinista (mulberry32). */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round2 = (value: number) => Math.round(value * 100) / 100;
const round8 = (value: number) => Math.round(value * 1e8) / 1e8;

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function monthsAgo(months: number, day: number): string {
  const now = new Date();
  return dayKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, day)));
}

function daysFromToday(days: number): string {
  return dayKey(new Date(Date.now() + days * 86_400_000));
}

async function main() {
  // 1) Guardas: entorno, base esperada y conexión real.
  if (isProductionEnv(config.nodeEnv)) fail('no se ejecuta con NODE_ENV=production.');
  if (!allowedDatabase(config.databaseName)) fail(`la base tiene que ser ${NON_PRODUCTION_DATABASES.join(' o ')}.`);
  await mongoose.connect(config.mongodbUri);
  if (!allowedDatabase(mongoose.connection.name)) {
    await mongoose.disconnect();
    fail(`conectado a "${mongoose.connection.name}", que no es una base de desarrollo.`);
  }
  console.log(`Base de desarrollo: ${mongoose.connection.name}`);

  // 2) Idempotencia: si ya está sembrada, no se toca nada.
  if (await User.exists({ email: DEMO_EMAIL })) {
    console.log(`Ya existe ${DEMO_EMAIL}. No se cambia nada (el seed no borra datos).`);
    await mongoose.disconnect();
    return;
  }

  const rand = random(SEED);
  const jitter = (base: number, spread: number) => round2(base * (1 + (rand() * 2 - 1) * spread));

  // 3) Usuarios sintéticos. La contraseña es de prueba y solo vale para esta base.
  const password = process.env.SEED_PASSWORD?.trim() || crypto.randomBytes(9).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 12);
  const demo = await User.create({ email: DEMO_EMAIL, username: 'demo', passwordHash, name: 'Demo Balance' });
  const friend = await User.create({ email: FRIEND_EMAIL, username: 'amiga', passwordHash, name: 'Amiga Demo' });
  const userId = String(demo._id);

  // 4) Cuentas de todos los tipos (saldo inicial como al crearlas desde la app).
  const account = (name: string, platform: string, kind: string, tracking: 'balance' | 'positions', balance: number) =>
    Account.create({ userId, name, platform, kind, tracking, currency: 'EUR', balance });
  const bank = await account('Banco Demo', 'Banco Demo', 'bank', 'balance', 3200);
  const cash = await account('Efectivo', 'Efectivo', 'cash', 'balance', 180);
  const broker = await account('Bróker Demo', 'Bróker Demo', 'broker', 'positions', 0);
  const exchange = await account('Exchange Demo', 'Exchange Demo', 'exchange', 'positions', 0);
  const wallet = await account('Monedero frío', 'Monedero', 'wallet', 'positions', 0);
  const goods = await account('Bienes', 'Bienes', 'other', 'positions', 0);

  // 5) Posiciones. Precios manuales y fijos: el seed no depende de cotizaciones externas.
  const holding = (accountId: unknown, name: string, symbol: string, assetClass: string, price: number, quantity = 0) =>
    Holding.create({
      userId, accountId, name, symbol, assetClass, currency: 'EUR', quantity,
      unitMarketValue: price, valuedAt: new Date(), priceSource: 'manual', followMarket: false,
    });
  const etf = await holding(broker._id, 'MSCI World (demo)', 'IWDA', 'etf', 101.4);
  const stock = await holding(broker._id, 'Acción Demo', 'DEMO', 'stock', 38.2);
  const btc = await holding(exchange._id, 'Bitcoin', 'BTC', 'crypto', 78_500);
  const eth = await holding(exchange._id, 'Ethereum', 'ETH', 'crypto', 2_640);
  const coldBtc = await holding(wallet._id, 'Bitcoin', 'BTC', 'crypto', 78_500);
  await holding(goods._id, 'Reloj (demo)', '', 'personal_good', 690, 1);

  await Extra.create([
    { userId, place: 'objeto', name: 'Reloj Seiko (demo)', valueEur: 690, costEur: 520, notes: 'Dato sintético' },
    { userId, place: 'cs2', name: 'Skin de CS2 (demo)', valueEur: 340, costEur: 410, notes: 'Dato sintético con pérdida' },
  ]);

  // 6) Movimientos por el libro, en orden cronológico.
  const book = async (input: Omit<MovementInput, 'currency' | 'applyToBalances'>) =>
    createMovement(userId, { currency: 'EUR', applyToBalances: true, confirmDuplicate: true, ...input });
  const id = (doc: { _id: unknown }) => String(doc._id);

  // Trayectorias de precio deterministas: ganancias en BTC y el ETF, pérdida en ETH y la acción.
  const path = (from: number, to: number, month: number) => round2(from + ((to - from) * month) / (MONTHS - 1) * (0.92 + rand() * 0.16));
  let movements = 0;

  for (let m = MONTHS - 1; m >= 0; m -= 1) {
    const step = MONTHS - 1 - m;
    await book({ type: 'income', date: monthsAgo(m, 1), amount: 2300, category: 'Nómina', description: 'Nómina (demo)', accountId: id(bank) });
    await book({ type: 'expense', date: monthsAgo(m, 3), amount: 750, category: 'Casa', description: 'Alquiler (demo)', accountId: id(bank) });
    for (const [day, label] of [[6, 'Supermercado'], [13, 'Supermercado'], [20, 'Supermercado'], [27, 'Supermercado']] as const) {
      await book({ type: 'expense', date: monthsAgo(m, day), amount: jitter(72, 0.25), category: 'Comida', description: `${label} (demo) ${day}`, accountId: id(bank) });
    }
    await book({ type: 'expense', date: monthsAgo(m, 9), amount: 12.99, category: 'Suscripciones', description: 'Música (demo)', accountId: id(bank) });
    await book({ type: 'transfer', date: monthsAgo(m, 16), amount: 40, description: 'Retirada en cajero (demo)', accountId: id(bank), counterAccountId: id(cash) });
    await book({ type: 'expense', date: monthsAgo(m, 17), amount: jitter(28, 0.4), category: 'Ocio', description: 'Cena (demo)', accountId: id(cash) });
    movements += 9;

    // Aportación al bróker y compra del ETF.
    await book({ type: 'transfer', date: monthsAgo(m, 2), amount: 300, description: 'Aportación al bróker (demo)', accountId: id(bank), counterAccountId: id(broker) });
    const etfPrice = path(84, 101, step);
    await book({ type: 'buy', date: monthsAgo(m, 4), amount: 250, description: 'Compra ETF (demo)', accountId: id(broker), holdingId: id(etf), quantity: round8(250 / etfPrice) });
    movements += 2;

    // Aportación al exchange y compras de BTC y ETH.
    await book({ type: 'transfer', date: monthsAgo(m, 2), amount: 220, description: 'Aportación al exchange (demo)', accountId: id(bank), counterAccountId: id(exchange) });
    const btcPrice = path(56_000, 78_500, step);
    const ethPrice = path(3_450, 2_640, step);
    await book({ type: 'buy', date: monthsAgo(m, 5), amount: 150, description: 'Compra BTC (demo)', accountId: id(exchange), holdingId: id(btc), quantity: round8(150 / btcPrice) });
    await book({ type: 'buy', date: monthsAgo(m, 5), amount: 60, description: 'Compra ETH (demo)', accountId: id(exchange), holdingId: id(eth), quantity: round8(60 / ethPrice) });
    await book({ type: 'fee', date: monthsAgo(m, 5), amount: 1.5, description: 'Comisión exchange (demo)', accountId: id(exchange) });
    movements += 4;

    if (step === 5 || step === 10) {
      const stockPrice = path(46, 38.2, step);
      await book({ type: 'buy', date: monthsAgo(m, 11), amount: 200, description: 'Compra acción (demo)', accountId: id(broker), holdingId: id(stock), quantity: round8(200 / stockPrice) });
      movements += 1;
    }
    if (step === 8) {
      await book({ type: 'income', date: monthsAgo(m, 15), amount: 18.4, category: 'Dividendo', description: 'Dividendo (demo)', accountId: id(broker) });
      movements += 1;
    }
  }

  // Venta parcial del ETF con ganancia y traspaso de BTC al monedero (mismo dueño, conserva coste).
  const etfNow = await Holding.findById(etf._id).lean();
  await book({ type: 'sell', date: daysFromToday(-20), amount: round2((etfNow!.quantity / 4) * 100.2), description: 'Venta parcial ETF (demo)', accountId: id(broker), holdingId: id(etf), quantity: round8(etfNow!.quantity / 4) });
  const btcNow = await Holding.findById(btc._id).lean();
  await book({ type: 'transfer', date: daysFromToday(-10), amount: round2((btcNow!.quantity / 3) * 78_500), description: 'BTC al monedero frío (demo)', accountId: id(exchange), counterAccountId: id(wallet), holdingId: id(btc), counterHoldingId: id(coldBtc), quantity: round8(btcNow!.quantity / 3) });
  movements += 2;

  // 7) Planes: liquidez, patrimonio, inversión por tandas y viaje compartido.
  const today = daysFromToday(0);
  await Plan.create({
    userId, name: 'Colchón de 6 meses (demo)', kind: 'liquidez', openingBalance: 2000, startDate: monthsAgo(6, 1),
    targetAmount: 9000, targetDate: daysFromToday(365), monthlySavings: 400, linkedAccountIds: [bank._id],
    recurring: [{ name: 'Alquiler', amount: 750, dayOfMonth: 3, direction: 'out' }],
    plannedExpenses: [{ name: 'Seguro del coche', amount: 380, date: daysFromToday(60), status: 'expected' }],
    incomes: [{ name: 'Paga extra', amount: 1200, date: daysFromToday(30), status: 'expected' }],
  });
  await Plan.create({
    userId, name: 'Llegar a 50.000 € (demo)', kind: 'patrimonio', openingBalance: 12_000, startDate: monthsAgo(MONTHS, 1),
    targetAmount: 50_000, targetDate: daysFromToday(3 * 365), monthlySavings: 700,
  });
  await Plan.create({
    userId, name: 'Cripto por tandas (demo)', kind: 'inversion', openingBalance: 0, startDate: monthsAgo(3, 1),
    targetAmount: 1800, targetDate: daysFromToday(180), monthlySavings: 300,
    buys: [
      { asset: 'bitcoin', amount: 500, date: monthsAgo(2, 10), done: true, doneAt: monthsAgo(2, 10), priceEur: 71_000, spent: 500, quantity: round8(500 / 71_000), manual: true, manualAt: monthsAgo(2, 10), manualPrice: 71_000 },
      { asset: 'bitcoin', amount: 500, date: '' },
      { asset: 'ethereum', amount: 400, date: daysFromToday(45) },
      { asset: 'ethereum', amount: 400, date: '' },
    ],
    watch: { dropPct: 5, risePct: 8, zones: [{ asset: 'bitcoin', belowEur: 70_000 }], refs: [], fired: [] },
  });
  const friendId = friend._id;
  await Plan.create({
    userId, name: 'Viaje a Lisboa (demo)', kind: 'gastos', joinCode: `DEMO-${SEED}`,
    openingBalance: 0, startDate: daysFromToday(-15), targetAmount: 1400, targetDate: daysFromToday(15), monthlySavings: 0,
    members: [
      { userId: demo._id, name: 'Demo', color: '#0ea5e9' },
      { userId: friendId, name: 'Amiga', color: '#f97316' },
    ],
    tripExpenses: [
      { name: 'Hotel (demo)', amount: 420, paidBy: demo._id, paidByName: 'Demo', category: 'alojamiento', counts: true, splitAmong: [demo._id, friendId], date: daysFromToday(-12), charge: 'none', receipt: DEMO_RECEIPT },
      { name: 'Cena (demo)', amount: 86, paidBy: friendId, paidByName: 'Amiga', category: 'comida', counts: true, splitAmong: [demo._id, friendId], date: daysFromToday(-11), charge: 'pending', receipt: DEMO_RECEIPT },
      { name: 'Tren (demo)', amount: 64, paidBy: demo._id, paidByName: 'Demo', category: 'transporte', counts: false, splitAmong: [demo._id, friendId], date: daysFromToday(-10), charge: 'none' },
    ],
    tripStatus: 'active',
  });

  // 8) Orden límite abierta muy por debajo del precio: interna de Balance, no se ejecuta sola.
  await LimitOrder.create({ userId, asset: 'bitcoin', spendEur: 200, limitPrice: 40_000, limitCurrency: 'USD', accountId: exchange._id, holdingId: btc._id, status: 'open' });

  // 9) Histórico para los gráficos: instantánea de hoy con el libro y paseo determinista hacia atrás.
  await recordSnapshot(userId);
  const current = await Snapshot.findOne({ userId: demo._id, day: today }).lean();
  let valued = current?.valuedEur ?? 9000;
  let invested = current?.investedEur ?? 3000;
  let cryptoEur = current?.cryptoEur ?? 1500;
  const rows = [];
  for (let d = 1; d <= HISTORY_DAYS; d += 1) {
    const drift = 1 - 0.0011 + (rand() - 0.5) * 0.012;
    valued = round2(Math.max(500, valued / drift));
    invested = round2(Math.max(0, invested * (1 - 0.0016 + (rand() - 0.5) * 0.01)));
    cryptoEur = round2(Math.max(0, cryptoEur * (1 - 0.002 + (rand() - 0.5) * 0.03)));
    const day = daysFromToday(-d);
    rows.push({
      updateOne: {
        filter: { userId: demo._id, day },
        update: { $setOnInsert: { userId: demo._id, day, valuedEur: valued, netWorthEur: valued, complete: true, availableEur: round2(Math.max(0, valued - invested - cryptoEur)), investedEur: invested, cryptoEur } },
        upsert: true,
      },
    });
  }
  await Snapshot.bulkWrite(rows);

  console.log(`✅ Seed listo: 2 usuarios, 6 cuentas, 6 posiciones, 2 extras, ${movements} movimientos, 4 planes, 1 orden límite, ${HISTORY_DAYS} días de histórico, 2 justificantes de prueba.`);
  console.log(`   Acceso de desarrollo: ${DEMO_EMAIL} / ${process.env.SEED_PASSWORD ? '(SEED_PASSWORD)' : password}  — credencial sintética, solo para esta base.`);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error('❌ seed-dev:', error instanceof Error ? error.message : error);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
