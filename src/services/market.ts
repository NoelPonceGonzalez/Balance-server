import { Account } from '../models/Account.js';
import { Alert } from '../models/Alert.js';
import { Follow } from '../models/Follow.js';
import { bandAllowed, followBook, mayTellMove, type Followed } from '../domain/follow.js';
import { Holding } from '../models/Holding.js';
import { Notification } from '../models/Notification.js';
import { Quote } from '../models/Quote.js';
import { HttpError } from '../http.js';
import { roundMoney, toEur } from '../domain/finance.js';
import {
  closestQuote,
  downsample,
  evaluateBand,
  evaluateLevel,
  isQuoteId,
  pickAutoLink,
  rankCandidates,
  priceForHolding,
  priceInEur,
  quoteKey,
  sharesForLump,
  sourceLabel,
  type Candidate,
  type LiveQuote,
  type PriceGrain,
  type QuoteSource,
} from '../domain/market.js';
import { recordSnapshot } from './ledger.js';
import { resolveSkinLink, skinBaseName } from '../domain/skins.js';
import { csfloatBoard, scheduleSkinRefresh, searchSkins } from './skins.js';
import { sendToUser } from './push.js';
import { checkPurchaseWatches, offerIdentity, purchasesFor } from './watches.js';
import { checkInvestPlans, investCoins } from './invest-watch.js';
import { checkLimitOrders, limitAssets } from './limit-orders.js';
import { checkAssetEvents } from './asset-events.js';
import { checkSkinWatches, checkTrackedListings } from './csfloat-listings.js';
import { withMoves } from './story.js';
import { CATALOG, CATALOG_GROUPS, isRawValue, movers } from '../domain/catalog.js';
import { runJob } from '../ops/jobs.js';
import { amountFormat } from '../domain/money-text.js';

const UA = 'Mozilla/5.0';
const FRESH_MS = 45_000;
const STALE_MS = 3 * 60_000;
const TRACKED = new Set(['crypto', 'stock', 'etf']);
const ETF_BOARD = ['VWCE.DE', 'SXR8.DE', 'EUNL.DE', 'QDVE.DE', 'VUSA.DE', 'IWDA.AS', 'CSPX.L', 'EQAC.DE'];
const STABLES = new Set(['usdt', 'usdc', 'dai', 'fdusd', 'tusd', 'usde', 'usds', 'eurc', 'pyusd']);
type TapeKind = 'crypto' | 'etf' | 'stock' | 'gold' | 'silver' | 'oil' | 'copper' | 'index';
type BoardSlot = { key: string; kind: TapeKind };
const STOCK_BOARD = ['AAPL', 'MSFT', 'NVDA', 'GOOGL', 'AMZN', 'META', 'TSLA', 'AVGO', 'AMD', 'NFLX', 'JPM', 'V', 'ASML.AS', 'MC.PA', 'SAP.DE', 'SIE.DE', 'OR.PA', 'AIR.PA'];
const GOLD_BOARD = ['GC=F'];
const SILVER_BOARD = ['SI=F'];
const OIL_BOARD = ['BZ=F'];
const COPPER_BOARD = ['HG=F'];
const INDEX_BOARD = ['^IBEX', '^GDAXI', '^STOXX50E', '^GSPC', '^IXIC', '^DJI', '^FTSE', '^FCHI'];
let boardSlots: BoardSlot[] = [
  ...ETF_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'etf' as const })),
  ...STOCK_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'stock' as const })),
  ...GOLD_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'gold' as const })),
  ...SILVER_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'silver' as const })),
  ...OIL_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'oil' as const })),
  ...COPPER_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'copper' as const })),
  ...INDEX_BOARD.map((symbol) => ({ key: quoteKey('yahoo', symbol), kind: 'index' as const })),
];

interface GameRow {
  key: string;
  kind: 'cs2' | 'tf2';
  name: string;
  image: string | null;
  appIcon: string | null;
  priceEur: number;
  fetchedAt: string;
}
let gameRows: GameRow[] = [];
let gameAt = 0;

let refreshing: Promise<void> | null = null;
let lastAttemptAt = 0;
let lastError: string | null = null;
let fxCache: Record<string, number> = {};

async function readJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
  if (response.status === 429) throw new Error('429');
  if (!response.ok) throw new Error(`La fuente ha respondido ${response.status}.`);
  return response.json();
}

function limited(error: unknown): boolean {
  return error instanceof Error && error.message === '429';
}

function headline(error: unknown, fallback: string) {
  if (limited(error)) return;
  const message = error instanceof Error ? error.message : fallback;
  if (/ha respondido \d+/.test(message)) return;
  lastError = message;
}

function geckoHeaders(): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const key = process.env.COINGECKO_API_KEY?.trim();
  if (key) headers['x-cg-demo-api-key'] = key;
  return headers;
}

async function loadFx(): Promise<Record<string, number>> {
  try {
    const data = (await readJson('https://api.frankfurter.app/latest?from=EUR', { accept: 'application/json' })) as { rates?: Record<string, number> };
    if (data.rates) fxCache = data.rates;
  } catch (error) {
    if (!Object.keys(fxCache).length) headline(error, 'Sin tipo de cambio.');
  }
  return fxCache;
}

export async function priceAt(source: QuoteSource, externalId: string, at: Date): Promise<{ priceEur: number; quotedAt: string; grain: PriceGrain }> {
  if (!isQuoteId(source, externalId)) throw new HttpError(400, 'Esa cotización no es válida.');
  const target = at.getTime();
  if (source === 'coingecko') {
    const from = Math.floor(target / 1000) - 36 * 3600;
    const to = Math.floor(target / 1000) + 36 * 3600;
    const data = (await readJson(
      `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(externalId)}/market_chart/range?vs_currency=eur&from=${from}&to=${to}`,
      geckoHeaders(),
    )) as { prices?: [number, number][] };
    const hit = closestQuote((data.prices || []).map(([ms, price]) => ({ at: ms, price })), target);
    if (!hit) throw new HttpError(404, 'No hay precio de esa cripto en esa fecha.');
    return { priceEur: hit.price, quotedAt: new Date(hit.at).toISOString(), grain: hit.grain };
  }
  const ageDays = (Date.now() - target) / 86_400_000;
  const intervals: { interval: string; pad: number }[] = ageDays <= 6
    ? [{ interval: '1m', pad: 3600 }, { interval: '1h', pad: 6 * 3600 }, { interval: '1d', pad: 3 * 86_400 }]
    : ageDays <= 700
      ? [{ interval: '1h', pad: 6 * 3600 }, { interval: '1d', pad: 3 * 86_400 }]
      : [{ interval: '1d', pad: 3 * 86_400 }];
  let hit: { price: number; at: number; grain: PriceGrain } | null = null;
  let currency = 'EUR';
  for (const attempt of intervals) {
    const data = (await readJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(externalId)}?period1=${Math.floor(target / 1000) - attempt.pad}&period2=${Math.floor(target / 1000) + attempt.pad}&interval=${attempt.interval}`,
      { 'user-agent': UA, accept: 'application/json' },
    )) as {
      chart?: {
        result?: {
          meta?: { currency?: string };
          timestamp?: number[];
          indicators?: { quote?: { close?: (number | null)[] }[] };
        }[];
      };
    };
    const result = data.chart?.result?.[0];
    const stamps = result?.timestamp || [];
    const closes = result?.indicators?.quote?.[0]?.close || [];
    const points = stamps.flatMap((stamp, index) => {
      const price = closes[index];
      return price != null && price > 0 ? [{ at: stamp * 1000, price }] : [];
    });
    hit = closestQuote(points, target);
    currency = (result?.meta?.currency || 'EUR').toUpperCase();
    if (hit) break;
  }
  if (!hit) throw new HttpError(404, 'No hay precio de ese valor en esa fecha.');
  const day = new Date(hit.at).toISOString().slice(0, 10);
  const perEur = await eurPerForeignOn(currency, day);
  if (perEur == null) throw new HttpError(404, `No hay cambio a euros de ${currency} ese día.`);
  return { priceEur: hit.price * perEur, quotedAt: new Date(hit.at).toISOString(), grain: hit.grain };
}

async function eurPerForeignOn(currency: string, day: string): Promise<number | null> {
  if (currency === 'EUR') return 1;
  const data = (await readJson(`https://api.frankfurter.app/${day}?from=EUR&to=${encodeURIComponent(currency)}`, { accept: 'application/json' })) as {
    rates?: Record<string, number>;
  };
  const foreign = data.rates?.[currency];
  if (foreign == null || !(foreign > 0)) return null;
  return 1 / foreign;
}

export async function searchMarket(query: string, assetClass?: string): Promise<Candidate[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const wantCrypto = !assetClass || assetClass === 'crypto';
  const wantListed = !assetClass || assetClass === 'stock' || assetClass === 'etf' || assetClass === 'index';
  const [coins, listings] = await Promise.all([
    wantCrypto ? searchCoins(q).catch(() => []) : Promise.resolve([]),
    wantListed ? searchListings(q).catch(() => []) : Promise.resolve([]),
  ]);
  const ranked = rankCandidates(q, [...coins, ...listings]);
  if (assetClass === 'crypto') return ranked.filter((item) => item.source === 'coingecko');
  if (assetClass === 'etf') return ranked.filter((item) => item.kind === 'etf');
  if (assetClass === 'stock') return ranked.filter((item) => item.kind === 'stock');
  if (assetClass === 'index') return ranked.filter((item) => item.kind === 'index');
  return ranked;
}

async function searchCoins(query: string): Promise<Candidate[]> {
  const data = (await readJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`, geckoHeaders())) as {
    coins?: { id?: string; symbol?: string; name?: string; large?: string; thumb?: string; market_cap_rank?: number | null }[];
  };
  return (data.coins || []).slice(0, 12).flatMap((coin) => {
    if (!coin.id || !isQuoteId('coingecko', coin.id)) return [];
    return [{
      source: 'coingecko' as const,
      externalId: coin.id,
      symbol: String(coin.symbol || '').toUpperCase(),
      name: coin.name || coin.id,
      image: coin.large || coin.thumb || null,
      rank: coin.market_cap_rank ?? null,
      kind: 'crypto' as const,
    }];
  });
}

async function searchListings(query: string): Promise<Candidate[]> {
  const data = (await readJson(
    `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=12&newsCount=0`,
    { 'user-agent': UA, accept: 'application/json' },
  )) as { quotes?: { symbol?: string; shortname?: string; longname?: string; quoteType?: string }[] };
  const allowed = new Set(['EQUITY', 'ETF', 'MUTUALFUND', 'INDEX']);
  return (data.quotes || []).flatMap((quote) => {
    if (!quote.symbol || !quote.quoteType || !allowed.has(quote.quoteType) || !isQuoteId('yahoo', quote.symbol)) return [];
    const kind = quote.quoteType === 'EQUITY' ? 'stock' as const : quote.quoteType === 'INDEX' ? 'index' as const : 'etf' as const;
    return [{
      source: 'yahoo' as const,
      externalId: quote.symbol,
      symbol: quote.symbol.toUpperCase(),
      name: quote.shortname || quote.longname || quote.symbol,
      image: null,
      rank: null,
      kind,
    }];
  });
}

async function fetchCoins(ids: string[]): Promise<LiveQuote[]> {
  if (!ids.length) return [];
  const data = (await readJson(
    `https://api.coingecko.com/api/v3/coins/markets?vs_currency=eur&ids=${ids.map(encodeURIComponent).join(',')}&sparkline=true&price_change_percentage=24h`,
    geckoHeaders(),
  )) as {
    id?: string;
    symbol?: string;
    name?: string;
    image?: string;
    current_price?: number;
    price_change_percentage_24h?: number | null;
    sparkline_in_7d?: { price?: number[] };
  }[];
  return data.flatMap((row) => {
    if (!row.id || row.current_price == null || !Number.isFinite(row.current_price)) return [];
    return [{
      source: 'coingecko' as const,
      externalId: row.id,
      symbol: String(row.symbol || '').toUpperCase(),
      name: row.name || row.id,
      image: row.image || null,
      nativePrice: row.current_price,
      nativeCurrency: 'EUR',
      priceEur: row.current_price,
      changePct: row.price_change_percentage_24h ?? null,
      changeLabel: '24 h' as const,
      sparkline: downsample(row.sparkline_in_7d?.price || []),
    }];
  });
}

async function fetchListing(symbol: string, fx: Record<string, number>): Promise<LiveQuote | null> {
  const data = (await readJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1h`,
    { 'user-agent': UA, accept: 'application/json' },
  )) as {
    chart?: {
      result?: {
        meta?: { regularMarketPrice?: number; currency?: string; chartPreviousClose?: number; shortName?: string; symbol?: string };
        indicators?: { quote?: { close?: (number | null)[] }[] };
      }[];
    };
  };
  const result = data.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta?.regularMarketPrice || !Number.isFinite(meta.regularMarketPrice)) return null;
  const currency = (meta.currency || 'USD').toUpperCase();
  // Índices, divisas y rentabilidades de bonos se guardan tal cual (puntos, tipo de cambio, %), no en euros.
  const points = isRawValue(symbol);
  const priceEur = points ? meta.regularMarketPrice : priceInEur(meta.regularMarketPrice, currency, fx);
  if (priceEur == null) return null;
  const previous = meta.chartPreviousClose;
  const changePct = previous && previous > 0 ? ((meta.regularMarketPrice - previous) / previous) * 100 : null;
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((value): value is number => value != null && Number.isFinite(value));
  return {
    source: 'yahoo',
    externalId: symbol,
    symbol: String(meta.symbol || symbol).toUpperCase(),
    name: meta.shortName || symbol,
    image: null,
    nativePrice: meta.regularMarketPrice,
    nativeCurrency: currency,
    priceEur,
    changePct,
    changeLabel: 'sesión',
    sparkline: downsample(closes),
  };
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, () => worker()));
  return out;
}

async function saveQuote(quote: LiveQuote) {
  await Quote.updateOne(
    { key: quoteKey(quote.source, quote.externalId) },
    {
      $set: {
        source: quote.source,
        externalId: quote.externalId,
        symbol: quote.symbol,
        name: quote.name,
        image: quote.image,
        nativePrice: quote.nativePrice,
        nativeCurrency: quote.nativeCurrency,
        priceEur: quote.priceEur,
        changePct: quote.changePct,
        changeLabel: quote.changeLabel,
        sparkline: quote.sparkline,
        fetchedAt: new Date(),
        error: null,
      },
    },
    { upsert: true },
  );
}

async function markQuoteError(source: QuoteSource, externalId: string, message: string) {
  await Quote.updateOne({ key: quoteKey(source, externalId) }, { $set: { error: message } });
}

function money(value: number): string {
  const abs = Math.abs(value);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return amountFormat({ style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: digits }).format(value);
}

function levelText(key: string, value: number): string {
  if (key.startsWith('yahoo:^')) {
    return `${amountFormat({ maximumFractionDigits: 2 }).format(value)} puntos`;
  }
  return money(value);
}

function signedPct(value: number): string {
  const abs = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(value));
  return `${value > 0 ? '+' : '−'}${abs} %`;
}

async function rememberAlert(userId: string, key: string) {
  await Alert.updateOne(
    { userId, quoteKey: key },
    { $setOnInsert: { userId, quoteKey: key, thresholdPct: 3, bandArmed: true, aboveArmed: true, belowArmed: true, enabled: true } },
    { upsert: true },
  );
}

async function autoLink() {
  const holdings = await Holding.find({
    followMarket: { $ne: false },
    assetClass: { $in: [...TRACKED] },
    $or: [{ quoteKey: null }, { quoteKey: '' }],
    symbol: { $nin: ['', null] },
  }).limit(40);
  const pending = holdings.filter((holding) => holding.symbol && holding.quoteCheckedSymbol !== holding.symbol).slice(0, 6);
  for (const holding of pending) {
    try {
      const found = await searchMarket(holding.symbol, holding.assetClass);
      const pick = pickAutoLink(holding.symbol, found);
      holding.quoteCheckedSymbol = holding.symbol;
      if (pick && ((pick.source === 'coingecko' && holding.assetClass === 'crypto') || (pick.source === 'yahoo' && holding.assetClass !== 'crypto'))) {
        holding.quoteSource = pick.source;
        holding.quoteId = pick.externalId;
        holding.quoteKey = quoteKey(pick.source, pick.externalId);
        holding.quoteImage = pick.image;
        holding.followMarket = true;
        await rememberAlert(String(holding.userId), holding.quoteKey);
      }
      await holding.save();
    } catch (error) {
      headline(error, 'No se ha podido buscar el símbolo.');
    }
  }
}

async function applyQuotes(fx: Record<string, number>) {
  const holdings = await Holding.find({ followMarket: { $ne: false }, quoteKey: { $nin: [null, ''] } });
  const keys = [...new Set(holdings.map((holding) => holding.quoteKey).filter((key): key is string => Boolean(key)))];
  const quotes = await Quote.find({ key: { $in: keys } });
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  const users = new Set<string>();
  for (const holding of holdings) {
    const quote = holding.quoteKey ? byKey.get(holding.quoteKey) : undefined;
    if (!quote || quote.priceEur == null) continue;
    const applied = priceForHolding(
      { nativePrice: quote.nativePrice, nativeCurrency: quote.nativeCurrency, priceEur: quote.priceEur },
      holding.currency,
      fx,
    );
    if (!applied) continue;
    const nextPrice = roundMoney(applied.unitMarketValue, 8);
    const nextRate = applied.eurPerUnit == null ? null : roundMoney(applied.eurPerUnit, 8);
    const moved = holding.unitMarketValue == null || Math.abs(holding.unitMarketValue - nextPrice) > Math.max(1e-8, Math.abs(nextPrice) * 1e-6);
    holding.unitMarketValue = nextPrice;
    holding.eurPerUnit = nextRate;
    holding.valuedAt = quote.fetchedAt;
    holding.priceSource = 'market';
    holding.change24hPct = quote.changePct;
    holding.quoteImage = quote.image;
    await holding.save();
    if (moved) users.add(String(holding.userId));
  }
  for (const userId of users) await recordSnapshot(userId);
}

/**
 * Qué siguen (cartera o estrella) los usuarios de estos pares usuario|activo. Tres consultas agrupadas para
 * todos, nunca una por usuario o activo.
 */
async function followOf(pairs: { userId: string; quoteKey: string }[]): Promise<Map<string, Map<string, Followed>>> {
  if (!pairs.length) return new Map();
  const users = [...new Set(pairs.map((pair) => pair.userId))];
  const keys = [...new Set(pairs.map((pair) => pair.quoteKey))];
  const [holdings, follows] = await Promise.all([
    Holding.find({ userId: { $in: users }, quoteKey: { $in: keys }, quantity: { $gt: 0 } }).select('userId accountId quoteKey quantity assetClass name followMarket'),
    Follow.find({ userId: { $in: users }, quoteKey: { $in: keys } }).select('userId quoteKey'),
  ]);
  const accountIds = [...new Set(holdings.map((holding) => String(holding.accountId)))];
  const archived = new Set(
    accountIds.length
      ? (await Account.find({ _id: { $in: accountIds }, archived: true }).select('_id')).map((account) => String(account._id))
      : [],
  );
  return followBook(
    holdings.map((holding) => ({
      userId: String(holding.userId),
      accountId: String(holding.accountId),
      quoteKey: holding.quoteKey,
      quantity: holding.quantity,
      assetClass: holding.assetClass,
      name: holding.name,
      followMarket: holding.followMarket,
    })),
    archived,
    follows.map((row) => ({ userId: String(row.userId), quoteKey: row.quoteKey })),
  );
}

export async function checkAlerts() {
  const alerts = await Alert.find({ enabled: { $ne: false } });
  if (!alerts.length) return;
  const quotes = await Quote.find({ key: { $in: alerts.map((alert) => alert.quoteKey) } });
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  // Contrato 2026-11-27: el aviso de «se mueve más de un X %» es general → solo si el activo está en cartera
  // o con estrella. Los avisos de precio (por encima / por debajo) son personalizados y van siempre.
  const follow = await followOf(
    alerts
      .filter((alert) => alert.userId && alert.watching && alert.thresholdPct > 0 && !alert.pctSetByUser)
      .map((alert) => ({ userId: String(alert.userId), quoteKey: alert.quoteKey })),
  );
  const levelWindow = 24 * 60 * 60 * 1000;
  for (const alert of alerts) {
    const quote = byKey.get(alert.quoteKey);
    if (!quote) continue;
    const age = Date.now() - new Date(quote.fetchedAt).getTime();
    const fresh = !quote.error && age <= STALE_MS;
    const priced = quote.priceEur != null && age <= levelWindow;
    if (!fresh && !priced) continue;
    if (!alert.userId) continue;
    const userId = String(alert.userId);
    const band = fresh
      ? evaluateBand(quote.changePct ?? null, { thresholdPct: alert.thresholdPct, armed: alert.bandArmed })
      : { fire: null, armed: alert.bandArmed };
    alert.bandArmed = band.armed;
    if (!alert.watching || alert.enabled === false) continue;
    const tell = async (title: string, body: string, direction: 'up' | 'down') => {
      if (!(await Alert.exists({ _id: alert._id, enabled: { $ne: false }, watching: true }))) return;
      await Notification.create({
        userId,
        quoteKey: quote.key,
        title,
        body,
        direction,
        changePct: quote.changePct,
        priceEur: quote.priceEur,
        image: quote.image,
      });
      await sendToUser(userId, { title, body, url: '/', image: quote.image, tag: quote.key });
    };
    if (band.fire && quote.changePct != null && alert.thresholdPct > 0 && bandAllowed(alert, mayTellMove(follow, userId, alert.quoteKey))) {
      const verb = band.fire === 'up' ? 'sube' : 'baja';
      await tell(
        `Cotización de ${quote.name} ${verb}`,
        `${signedPct(quote.changePct)} en ${quote.changeLabel}. Va por ${levelText(quote.key, quote.priceEur)}.`,
        band.fire,
      );
    }
    if (priced && alert.above != null) {
      const level = evaluateLevel(quote.priceEur, { direction: 'above', target: alert.above, armed: alert.aboveArmed });
      alert.aboveArmed = level.armed;
      if (level.fire) {
        await tell(
          `Cotización de ${quote.name} ha pasado de ${levelText(quote.key, alert.above)}`,
          `Ahora va por ${levelText(quote.key, quote.priceEur)}.`,
          'up',
        );
      }
    }
    if (priced && alert.below != null) {
      const level = evaluateLevel(quote.priceEur, { direction: 'below', target: alert.below, armed: alert.belowArmed });
      alert.belowArmed = level.armed;
      if (level.fire) {
        await tell(
          `Cotización de ${quote.name} ha bajado de ${levelText(quote.key, alert.below)}`,
          `Ahora va por ${levelText(quote.key, quote.priceEur)}.`,
          'down',
        );
      }
    }
    await Alert.updateOne(
      { _id: alert._id, watching: true, enabled: { $ne: false } },
      { $set: { bandArmed: alert.bandArmed, aboveArmed: alert.aboveArmed, belowArmed: alert.belowArmed } },
    );
  }
}

async function doRefresh() {
  lastAttemptAt = Date.now();
  lastError = null;
  const fx = await loadFx();
  await refreshBoard(fx);
  await autoLink();
  const holdings = await Holding.find({ followMarket: { $ne: false }, quoteKey: { $nin: [null, ''] } }).select('quoteKey quoteSource quoteId');
  const coins = [...new Set(holdings.filter((item) => item.quoteSource === 'coingecko' && item.quoteId).map((item) => item.quoteId as string))];
  const listings = [...new Set(holdings.filter((item) => item.quoteSource === 'yahoo' && item.quoteId).map((item) => item.quoteId as string))];
  const watched = await Alert.find({ enabled: { $ne: false }, watching: true }).select('quoteKey');
  // Los activos con estrella también se cotizan en cada pasada (misma frecuencia, solo lo que alguien sigue).
  const starred = await Follow.distinct('quoteKey');
  for (const alert of [...watched, ...starred.map((quoteKey) => ({ quoteKey }))]) {
    const key = String(alert.quoteKey || '');
    const cut = key.indexOf(':');
    if (cut < 1) continue;
    const source = key.slice(0, cut);
    const externalId = key.slice(cut + 1);
    if (source === 'coingecko' && externalId && !coins.includes(externalId)) coins.push(externalId);
    if (source === 'yahoo' && externalId && !listings.includes(externalId)) listings.push(externalId);
  }
  for (const asset of await investCoins()) if (!coins.includes(asset)) coins.push(asset);
  for (const asset of await limitAssets()) if (!coins.includes(asset)) coins.push(asset);
  try {
    const coinQuotes = await fetchCoins(coins);
    const got = new Set(coinQuotes.map((quote) => quote.externalId));
    for (const quote of coinQuotes) await saveQuote(quote);
    for (const id of coins) {
      if (!got.has(id)) await markQuoteError('coingecko', id, 'CoinGecko no ha devuelto este activo.');
    }
  } catch (error) {
    if (!limited(error)) {
      headline(error, 'CoinGecko no responde.');
      for (const id of coins) await markQuoteError('coingecko', id, error instanceof Error ? error.message : 'CoinGecko no responde.');
    }
  }
  const listed = await pool(listings, 4, async (symbol) => {
    try {
      const quote = await fetchListing(symbol, fx);
      if (!quote) {
        await markQuoteError('yahoo', symbol, 'Yahoo Finance no ha devuelto este símbolo.');
        return;
      }
      await saveQuote(quote);
    } catch (error) {
      const message = limited(error) ? 'Hay que esperar un momento para actualizar este precio.' : error instanceof Error ? error.message : 'Yahoo Finance no responde.';
      headline(error, 'Yahoo Finance no responde.');
      await markQuoteError('yahoo', symbol, message);
    }
  });
  void listed;
  await applyQuotes(fx);
  await checkAlerts();
  try {
    await checkInvestPlans();
  } catch (error) {
    console.error('plan de compras', error instanceof Error ? error.message : error);
  }
  try {
    await checkAssetEvents();
  } catch (error) {
    console.error('eventos', error instanceof Error ? error.message : error);
  }
  try {
    await checkPurchaseWatches();
  } catch (error) {
    console.error('compras', error instanceof Error ? error.message : error);
  }
  try {
    await checkLimitOrders();
  } catch (error) {
    console.error('órdenes límite', error instanceof Error ? error.message : error);
  }
  try {
    await checkTrackedListings();
    await checkSkinWatches();
  } catch (error) {
    console.error('anuncios', error instanceof Error ? error.message : error);
  }
  scheduleSkinRefresh();
}

let topCoins: { at: number; quotes: LiveQuote[]; all: LiveQuote[] } | null = null;

/** Las 40 primeras van al tablero (como antes); la lista completa (hasta 100) la usa la categoría Cripto. */
async function fetchTopCoins(): Promise<LiveQuote[]> {
  if (topCoins && Date.now() - topCoins.at < 3 * 60_000) return topCoins.quotes;
  const data = (await readJson(
    'https://api.coingecko.com/api/v3/coins/markets?vs_currency=eur&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=24h',
    geckoHeaders(),
  )) as {
    id?: string;
    symbol?: string;
    name?: string;
    image?: string;
    current_price?: number;
    price_change_percentage_24h?: number | null;
    sparkline_in_7d?: { price?: number[] };
  }[];
  const quotes = data
    .flatMap((row) => {
      if (!row.id || row.current_price == null || !Number.isFinite(row.current_price)) return [];
      const symbol = String(row.symbol || '').toUpperCase();
      if (STABLES.has(symbol.toLowerCase()) || symbol.includes('_')) return [];
      return [{
        source: 'coingecko' as const,
        externalId: row.id,
        symbol,
        name: row.name || row.id,
        image: row.image || null,
        nativePrice: row.current_price,
        nativeCurrency: 'EUR',
        priceEur: row.current_price,
        changePct: row.price_change_percentage_24h ?? null,
        changeLabel: '24 h' as const,
        sparkline: downsample(row.sparkline_in_7d?.price || []),
      }];
    });
  // Misma petición de siempre (per_page=100): antes se descartaban las que pasaban de 40.
  topCoins = { at: Date.now(), quotes: quotes.slice(0, 40), all: quotes };
  return topCoins.quotes;
}

export function refreshMarket(): Promise<void> {
  if (!refreshing) {
    refreshing = doRefresh()
      .catch((error) => {
        headline(error, 'No se han podido actualizar las cotizaciones.');
        console.error('mercado', error);
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

async function refreshBoard(fx: Record<string, number>) {
  const previous = new Map(boardSlots.map((slot) => [slot.key, slot]));
  let cryptos: BoardSlot[] = [];
  try {
    const coins = await fetchTopCoins();
    for (const quote of coins) {
      await saveQuote(quote);
      cryptos.push({ key: quoteKey(quote.source, quote.externalId), kind: 'crypto' });
    }
  } catch (error) {
    headline(error, 'CoinGecko no responde.');
  }
  if (!cryptos.length) cryptos = boardSlots.filter((slot) => slot.kind === 'crypto');

  const listed = [
    ...(await fillListed(ETF_BOARD, 'etf', fx, previous, 'Yahoo Finance no ha devuelto este ETF.')),
    ...(await fillListed(STOCK_BOARD, 'stock', fx, previous, 'Yahoo Finance no ha devuelto esta acción.')),
    ...(await fillListed(GOLD_BOARD, 'gold', fx, previous, 'Yahoo Finance no ha devuelto el oro.')),
    ...(await fillListed(SILVER_BOARD, 'silver', fx, previous, 'Yahoo Finance no ha devuelto la plata.')),
    ...(await fillListed(OIL_BOARD, 'oil', fx, previous, 'Yahoo Finance no ha devuelto el petróleo.')),
    ...(await fillListed(COPPER_BOARD, 'copper', fx, previous, 'Yahoo Finance no ha devuelto el cobre.')),
    ...(await fillListed(INDEX_BOARD, 'index', fx, previous, 'Yahoo Finance no ha devuelto el índice.')),
  ];
  const next = [...cryptos, ...listed];
  if (next.length) boardSlots = next;
  await refreshGames();
}

async function fillListed(
  symbols: string[],
  kind: 'etf' | 'stock' | 'gold' | 'silver' | 'oil' | 'copper' | 'index',
  fx: Record<string, number>,
  previous: Map<string, BoardSlot>,
  missing: string,
): Promise<BoardSlot[]> {
  const slots: (BoardSlot | null)[] = symbols.map(() => null);
  await pool(symbols, 4, async (symbol) => {
    const index = symbols.indexOf(symbol);
    const key = quoteKey('yahoo', symbol);
    try {
      const quote = await fetchListing(symbol, fx);
      if (!quote) {
        await markQuoteError('yahoo', symbol, missing);
        if (previous.has(key)) slots[index] = { key, kind };
        return;
      }
      await saveQuote(quote);
      slots[index] = { key, kind };
    } catch (error) {
      const message = limited(error) ? 'Hay que esperar un momento para actualizar este precio.' : error instanceof Error ? error.message : 'Yahoo Finance no responde.';
      headline(error, 'Yahoo Finance no responde.');
      await markQuoteError('yahoo', symbol, message);
      if (previous.has(key)) slots[index] = { key, kind };
    }
  });
  return slots.filter((slot): slot is BoardSlot => slot != null);
}

async function refreshGames() {
  if (gameRows.length && Date.now() - gameAt < 10 * 60_000) return;
  try {
    const board = await csfloatBoard();
    if (!board.length) return;
    gameRows = board.map((row) => ({
      key: `cs2:${row.name}`,
      kind: 'cs2' as const,
      name: row.name,
      image: null,
      appIcon: null,
      priceEur: row.priceEur,
      fetchedAt: new Date().toISOString(),
    }));
    gameAt = Date.now();
  } catch (error) {
    console.error('csfloat', error instanceof Error ? error.message : error);
  }
}

/* ───────── Catálogo bajo demanda (Bloque F.1) ─────────
   Cada categoría se cotiza al abrirla, como mucho cada 10 min, de una en una, con 2 peticiones a la vez y
   siempre después del ciclo de 60 s (avisos), que no cambia: así el catálogo no le quita ritmo ni cupo. */
const GROUP_TTL = 10 * 60_000;
const groupAt = new Map<string, number>();
const groupInflight = new Map<string, Promise<void>>();
let groupChain: Promise<void> = Promise.resolve();

async function refreshGroup(id: string) {
  const group = CATALOG_GROUPS.get(id);
  if (!group) return;
  if (refreshing) await refreshing;
  const fx = Object.keys(fxCache).length ? fxCache : await loadFx();
  await pool(group.entries.map((entry) => entry.symbol), 2, async (symbol) => {
    try {
      const quote = await fetchListing(symbol, fx);
      if (!quote) {
        await markQuoteError('yahoo', symbol, 'Yahoo Finance no ha devuelto este símbolo.');
        return;
      }
      await saveQuote(quote);
    } catch (error) {
      await markQuoteError('yahoo', symbol, limited(error) ? 'Hay que esperar un momento para actualizar este precio.' : error instanceof Error ? error.message : 'Yahoo Finance no responde.');
    }
  });
  groupAt.set(id, Date.now());
}

function queueGroup(id: string): Promise<void> {
  const running = groupInflight.get(id);
  if (running) return running;
  const run = groupChain
    .then(() => refreshGroup(id))
    .catch((error) => console.error('catálogo', error instanceof Error ? error.message : error))
    .finally(() => groupInflight.delete(id));
  groupChain = run;
  groupInflight.set(id, run);
  return run;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type CatalogQuote = { key: string; symbol: string; name: string; image?: string | null; source: string; priceEur: number; changePct?: number | null; changeLabel: string; sparkline?: number[]; fetchedAt?: Date | null; error?: string | null };

function catalogTape(quote: CatalogQuote, kind: string, name: string, sub?: string) {
  const fetchedAt = quote.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null;
  return {
    key: quote.key,
    kind,
    name,
    symbol: quote.symbol,
    image: quote.image || null,
    sourceLabel: sourceLabel(quote.source as QuoteSource),
    priceEur: quote.priceEur,
    changePct: quote.changePct ?? null,
    changeLabel: quote.changeLabel,
    sparkline: quote.sparkline || [],
    fetchedAt,
    stale: !fetchedAt || Date.now() - new Date(fetchedAt).getTime() > STALE_MS,
    error: quote.error || null,
    ...(sub ? { sub } : {}),
  };
}

function coinTape(quote: LiveQuote, at: number) {
  const fetchedAt = new Date(at).toISOString();
  return {
    key: quoteKey(quote.source, quote.externalId),
    kind: 'crypto',
    name: quote.name,
    symbol: quote.symbol,
    image: quote.image,
    sourceLabel: sourceLabel(quote.source),
    priceEur: quote.priceEur,
    changePct: quote.changePct,
    changeLabel: quote.changeLabel,
    sparkline: quote.sparkline,
    fetchedAt,
    stale: Date.now() - at > 2 * STALE_MS,
    error: null,
  };
}

/** Una categoría del catálogo con sus cotizaciones guardadas; si están viejas, se piden en segundo plano. */
export async function marketGroup(id: string) {
  if (id === 'crypto') {
    try {
      if (!topCoins || Date.now() - topCoins.at >= 3 * 60_000) await fetchTopCoins();
    } catch {
      // Sin respuesta de CoinGecko: se enseña lo último que hubo (con su antigüedad).
    }
    const items = topCoins ? topCoins.all.map((quote) => coinTape(quote, topCoins!.at)) : [];
    return { id, title: 'Cripto', kind: 'crypto', total: items.length, loading: false, updatedAt: topCoins ? new Date(topCoins.at).toISOString() : null, items };
  }
  const group = CATALOG_GROUPS.get(id);
  if (!group) throw new HttpError(404, 'Esa categoría no existe.');
  const keys = group.entries.map((entry) => quoteKey('yahoo', entry.symbol));
  const old = Date.now() - (groupAt.get(id) ?? 0) > GROUP_TTL;
  const run = old ? queueGroup(id) : groupInflight.get(id);
  let quotes = await Quote.find({ key: { $in: keys } }).lean();
  if (!quotes.length && run) {
    // Primera vez: se espera un poco a que lleguen (sin bloquear más de 9 s).
    await Promise.race([run, wait(9_000)]);
    quotes = await Quote.find({ key: { $in: keys } }).lean();
  }
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  const items = group.entries.flatMap((entry) => {
    const quote = byKey.get(quoteKey('yahoo', entry.symbol));
    if (!quote || quote.priceEur == null) return [];
    return [catalogTape(quote as CatalogQuote, group.kind, entry.name, entry.sub)];
  });
  const newest = items.reduce((max, item) => (item.fetchedAt && item.fetchedAt > max ? item.fetchedAt : max), '');
  return { id, title: group.title, kind: group.kind, total: group.entries.length, loading: groupInflight.has(id), updatedAt: newest || null, items };
}

/** Índice del catálogo para la búsqueda (nombres y símbolos, sin precios). */
export function catalogIndex() {
  const listed = CATALOG.flatMap((group) => group.entries.map((entry) => ({ key: quoteKey('yahoo', entry.symbol), group: group.id, kind: group.kind, symbol: entry.symbol, name: entry.name, sub: entry.sub || null, image: null as string | null })));
  const coins = (topCoins?.all || []).map((quote) => ({ key: quoteKey(quote.source, quote.externalId), group: 'crypto', kind: 'crypto', symbol: quote.symbol, name: quote.name, sub: null, image: quote.image }));
  return { entries: [...coins, ...listed] };
}

let overview: { at: number; data: Awaited<ReturnType<typeof buildOverview>> } | null = null;

/** Resumen de categorías y mayores movimientos para la portada. Igual para todos los usuarios: caché de 60 s. */
async function buildOverview() {
  const keys = CATALOG.flatMap((group) => group.entries.map((entry) => quoteKey('yahoo', entry.symbol)));
  const quotes = (await Quote.find({ key: { $in: keys } }).lean()) as unknown as CatalogQuote[];
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  const now = Date.now();
  const groups = CATALOG.map((group) => {
    const rows = group.entries.flatMap((entry) => {
      const quote = byKey.get(quoteKey('yahoo', entry.symbol));
      return quote && quote.priceEur != null && !quote.error ? [{ entry, quote }] : [];
    });
    const lead = [...rows].filter((row) => row.quote.changePct != null).sort((a, b) => Math.abs(b.quote.changePct ?? 0) - Math.abs(a.quote.changePct ?? 0))[0];
    return { id: group.id, title: group.title, kind: group.kind as string, total: group.entries.length, priced: rows.length, lead: lead ? { symbol: lead.quote.symbol, name: lead.entry.name, changePct: lead.quote.changePct ?? null } : null };
  });
  const coins = topCoins?.all || [];
  const coinLead = [...coins].filter((quote) => quote.changePct != null).sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0))[0];
  groups.unshift({ id: 'crypto', title: 'Cripto', kind: 'crypto', total: coins.length, priced: coins.length, lead: coinLead ? { symbol: coinLead.symbol, name: coinLead.name, changePct: coinLead.changePct } : null });
  const stockRows = CATALOG.filter((group) => group.kind === 'stock').flatMap((group) => group.entries.flatMap((entry) => {
    const quote = byKey.get(quoteKey('yahoo', entry.symbol));
    return quote && quote.priceEur != null ? [{ ...catalogTape(quote, 'stock', entry.name, group.title), changePct: quote.changePct ?? null, fetchedAt: quote.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null, error: quote.error || null }] : [];
  }));
  const coinRows = topCoins ? coins.map((quote) => coinTape(quote, topCoins!.at)) : [];
  return {
    groups,
    movers: {
      // Bolsa: la sesión más reciente leída en las últimas 24 h. Cripto: 24 h de CoinGecko.
      bolsa: movers(stockRows, now, 24 * 3_600_000),
      cripto: movers(coinRows, now, 30 * 60_000),
    },
  };
}

async function catalogOverview() {
  if (overview && Date.now() - overview.at < 60_000) return overview.data;
  const data = await buildOverview();
  overview = { at: Date.now(), data };
  return data;
}

export async function ensureFresh() {
  if (Date.now() - lastAttemptAt < FRESH_MS) return;
  await refreshMarket();
}

export function startMarketLoop() {
  // MACROFASE 06 (G): misma vuelta cada minuto, ahora registrada (duración, fallos) y, si se activa
  // JOBS_COORDINATION, solo en la instancia que tiene el lease. Prioridad alta: nunca espera a otros procesos.
  const tick = () => void runJob('mercado', refreshMarket, { priority: 'high', intervalMs: 60_000 });
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  setTimeout(tick, 2_000).unref?.();
}

export async function attachQuote(userId: string, holdingId: string, source: QuoteSource, externalId: string) {
  if (!isQuoteId(source, externalId)) throw new HttpError(400, 'Esa cotización no es válida.');
  const holding = await Holding.findOne({ _id: holdingId, userId });
  if (!holding) throw new HttpError(404, 'Ese activo no existe.');
  const fits = source === 'coingecko' ? holding.assetClass === 'crypto' : holding.assetClass === 'stock' || holding.assetClass === 'etf';
  if (!fits) throw new HttpError(400, 'Elige una criptomoneda de CoinGecko o una acción o ETF de bolsa.');
  const key = quoteKey(source, externalId);
  holding.quoteSource = source;
  holding.quoteId = externalId;
  holding.quoteKey = key;
  holding.followMarket = true;
  holding.quoteCheckedSymbol = holding.symbol;
  await holding.save();
  await rememberAlert(userId, key);
  await refreshMarket();
  return Holding.findById(holding._id);
}

export async function unlinkQuote(userId: string, holdingId: string) {
  const holding = await Holding.findOneAndUpdate(
    { _id: holdingId, userId },
    {
      $set: {
        followMarket: false,
        quoteKey: null,
        quoteSource: null,
        quoteId: null,
        priceSource: 'manual',
        change24hPct: null,
        quoteImage: null,
      },
    },
    { new: true },
  );
  if (!holding) throw new HttpError(404, 'Ese activo no existe.');
  return holding;
}

export async function marketFor(userId: string) {
  if (Date.now() - lastAttemptAt >= FRESH_MS) void refreshMarket();
  const [holdings, accounts, alerts, follows] = await Promise.all([
    Holding.find({ userId }).sort({ name: 1 }),
    Account.find({ userId, archived: { $ne: true } }),
    Alert.find({ userId }),
    Follow.find({ userId }).select('quoteKey'),
  ]);
  const names = new Map(accounts.map((account) => [String(account._id), account.name]));
  const tracked = holdings.filter((holding) => TRACKED.has(holding.assetClass) && names.has(String(holding.accountId)));
  const linked = tracked.filter((holding) => holding.followMarket !== false && holding.quoteKey);
  const quotes = await Quote.find({ key: { $in: linked.map((holding) => holding.quoteKey) } });
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  const alertOf = new Map(alerts.map((alert) => [alert.quoteKey, alert]));
  const items = linked.map((holding) => {
    const quote = holding.quoteKey ? byKey.get(holding.quoteKey) : undefined;
    const gross = holding.unitMarketValue == null ? null : holding.unitMarketValue * holding.quantity;
    const value = gross == null ? null : toEur(gross, holding.currency, holding.eurPerUnit ?? null);
    const alert = holding.quoteKey ? alertOf.get(holding.quoteKey) : undefined;
    const fetchedAt = quote?.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null;
    return {
      holdingId: String(holding._id),
      accountName: names.get(String(holding.accountId)) || '',
      name: quote?.name || holding.name,
      symbol: quote?.symbol || holding.symbol,
      assetClass: holding.assetClass,
      image: quote?.image || holding.quoteImage || null,
      source: quote?.source || holding.quoteSource,
      sourceLabel: quote ? sourceLabel(quote.source) : '',
      quoteKey: holding.quoteKey || null,
      priceEur: quote?.priceEur ?? null,
      changePct: quote?.changePct ?? null,
      changeLabel: quote?.changeLabel || '24 h',
      sparkline: quote?.sparkline || [],
      quantity: holding.quantity,
      valueEur: value?.ok ? value.eur : null,
      fetchedAt,
      stale: !fetchedAt || Date.now() - new Date(fetchedAt).getTime() > STALE_MS,
      error: quote?.error || null,
      alert: alert
        ? { thresholdPct: alert.thresholdPct, above: alert.above, below: alert.below, enabled: alert.enabled }
        : { thresholdPct: 3, above: null, below: null, enabled: true },
    };
  });
  const pending = tracked
    .filter((holding) => holding.followMarket !== false && !holding.quoteKey)
    .map((holding) => ({
      holdingId: String(holding._id),
      accountName: names.get(String(holding.accountId)) || '',
      name: holding.name,
      symbol: holding.symbol,
      assetClass: holding.assetClass,
    }));
  const boardQuotes = await Quote.find({ key: { $in: boardSlots.map((slot) => slot.key) } });
  const boardByKey = new Map(boardQuotes.map((quote) => [quote.key, quote]));
  const tape = (kind: TapeKind) =>
    boardSlots
      .filter((slot) => slot.kind === kind)
      .flatMap((slot) => {
        const quote = boardByKey.get(slot.key);
        if (!quote) return [];
        const fetchedAt = quote.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null;
        return [{
          key: slot.key,
          kind,
          name: quote.name,
          symbol: quote.symbol,
          image: quote.image || null,
          sourceLabel: sourceLabel(quote.source),
          priceEur: quote.priceEur,
          changePct: quote.changePct,
          changeLabel: quote.changeLabel,
          sparkline: quote.sparkline || [],
          fetchedAt,
          stale: !fetchedAt || Date.now() - new Date(fetchedAt).getTime() > STALE_MS,
          error: quote.error || null,
        }];
      });
  return {
    updatedAt: lastAttemptAt ? new Date(lastAttemptAt).toISOString() : null,
    warning: lastError,
    items,
    pending,
    cryptos: tape('crypto'),
    etfs: tape('etf'),
    stocks: tape('stock'),
    gold: tape('gold'),
    silver: tape('silver'),
    oil: tape('oil'),
    copper: tape('copper'),
    indices: tape('index'),
    cs2: cs2Tape(holdings, names).map(withoutSkinIds),
    tf2: gameTape('tf2'),
    icons: {
      cs2: gameRows.find((row) => row.kind === 'cs2' && row.appIcon)?.appIcon || null,
      tf2: gameRows.find((row) => row.kind === 'tf2' && row.appIcon)?.appIcon || null,
    },
    catalog: await catalogOverview(),
    purchases: await purchasesFor(userId),
    signals: await signalsFor(userId, alertOf),
    followed: await followedRows(items, follows.map((row) => row.quoteKey), alerts),
  };
}

/**
 * Sección «Siguiendo» de Mercado: lo que tienes en cartera y lo que sigues con estrella, una fila por activo,
 * con marcas de cartera, estrella y aviso de precio.
 */
async function followedRows(
  items: { quoteKey: string | null; quantity: number; assetClass: string; name: string; symbol: string; image: string | null; sourceLabel: string; priceEur: number | null; changePct: number | null; changeLabel: string; sparkline: number[]; fetchedAt: string | null; stale: boolean; error: string | null; accountName: string }[],
  starredKeys: string[],
  alerts: { quoteKey: string; watching?: boolean; enabled?: boolean; above?: number | null; below?: number | null }[],
) {
  const starred = new Set(starredKeys);
  const priced = new Set(alerts.filter((alert) => alert.watching && alert.enabled !== false && (alert.above != null || alert.below != null)).map((alert) => alert.quoteKey));
  const rows = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    if (!item.quoteKey || !(item.quantity > 1e-12)) continue;
    const current = rows.get(item.quoteKey);
    if (current) {
      const names = String(current.accounts || '');
      if (item.accountName && !names.split(' · ').includes(item.accountName)) current.accounts = names ? `${names} · ${item.accountName}` : item.accountName;
      continue;
    }
    rows.set(item.quoteKey, {
      key: item.quoteKey,
      kind: item.assetClass,
      name: item.name,
      symbol: item.symbol,
      image: item.image,
      sourceLabel: item.sourceLabel,
      priceEur: item.priceEur,
      changePct: item.changePct,
      changeLabel: item.changeLabel,
      sparkline: item.sparkline,
      fetchedAt: item.fetchedAt,
      stale: item.stale,
      error: item.error,
      held: true,
      starred: starred.has(item.quoteKey),
      alerted: priced.has(item.quoteKey),
      accounts: item.accountName,
    });
  }
  const loose = [...starred].filter((key) => !rows.has(key));
  const quotes = loose.length ? await Quote.find({ key: { $in: loose } }) : [];
  for (const quote of quotes) {
    const fetchedAt = quote.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null;
    rows.set(quote.key, {
      key: quote.key,
      kind: quote.source === 'coingecko' ? 'crypto' : 'stock',
      name: quote.name,
      symbol: quote.symbol,
      image: quote.image || null,
      sourceLabel: sourceLabel(quote.source),
      priceEur: quote.priceEur,
      changePct: quote.changePct,
      changeLabel: quote.changeLabel,
      sparkline: quote.sparkline || [],
      fetchedAt,
      stale: !fetchedAt || Date.now() - new Date(fetchedAt).getTime() > STALE_MS,
      error: quote.error || null,
      held: false,
      starred: true,
      alerted: priced.has(quote.key),
      accounts: '',
    });
  }
  return [...rows.values()];
}

/** Estrella: seguir un activo a mano (sin posición). No toca posiciones ni avisos de precio. */
export async function starQuote(userId: string, source: QuoteSource, externalId: string, on: boolean) {
  if (!isQuoteId(source, externalId)) throw new HttpError(400, 'Esa cotización no es válida.');
  const key = quoteKey(source, externalId);
  if (!on) {
    await Follow.deleteOne({ userId, quoteKey: key });
    return { key, starred: false };
  }
  await Follow.updateOne({ userId, quoteKey: key }, { $setOnInsert: { userId, quoteKey: key } }, { upsert: true });
  // Precio al momento si el activo aún no se cotizaba; si el proveedor no responde, la estrella queda igual.
  if (!(await Quote.exists({ key }))) await followQuote(source, externalId).catch(() => undefined);
  return { key, starred: true };
}

export async function signalsFor(userId: string, known?: Map<string, { quoteKey: string; above?: number | null; below?: number | null; aboveArmed: boolean; belowArmed: boolean; thresholdPct: number; watching?: boolean; enabled?: boolean; pctSetByUser?: Date | null }>) {
  const alerts = known
    ? [...known.values()].filter((alert) => alert.watching && alert.enabled !== false)
    : await Alert.find({ userId, enabled: { $ne: false }, watching: true });
  const quotes = await Quote.find({ key: { $in: alerts.map((alert) => alert.quoteKey) } });
  const byKey = new Map(quotes.map((quote) => [quote.key, quote]));
  const priceRows = alerts.flatMap((alert) => {
    const quote = byKey.get(alert.quoteKey);
    if (!quote) return [];
    const rules = [
      alert.above != null ? `por encima de ${levelText(alert.quoteKey, alert.above)}` : '',
      alert.below != null ? `por debajo de ${levelText(alert.quoteKey, alert.below)}` : '',
      alert.thresholdPct > 0 ? `si el día se mueve más de un ${alert.thresholdPct} %` : '',
    ].filter(Boolean);
    const crossed = (alert.above != null && alert.aboveArmed === false) || (alert.below != null && alert.belowArmed === false);
    return [{
      id: String((alert as { _id?: unknown })._id || alert.quoteKey),
      kind: 'precio' as const,
      name: quote.name,
      priceEur: quote.priceEur,
      above: alert.above,
      below: alert.below,
      note: crossed ? 'Ya ha cruzado. Sigue escuchando y vuelve a avisar cuando el precio salga y entre otra vez.' : `Escuchando${rules.length ? `: ${rules.join(' · ')}` : ''}.`,
      image: quote.image || null,
      quoteKey: alert.quoteKey,
      // Solo lectura (Bloque F.2): el formulario enseña el porcentaje y su origen sin cambiarlo.
      thresholdPct: alert.thresholdPct > 0 ? alert.thresholdPct : 0,
      pctByUser: Boolean(alert.pctSetByUser),
      changePct: quote.changePct ?? null,
      changeLabel: quote.changeLabel || '',
      fetchedAt: quote.fetchedAt ? new Date(quote.fetchedAt).toISOString() : null,
    }];
  });
  const listings = await purchasesFor(userId);
  const seen = await listingMarks(userId);
  const buys = await Promise.all(listings.map(async (row) => ({
    id: row.id,
    kind: 'compra' as const,
    name: row.label,
    priceEur: row.priceEur,
    above: null,
    below: row.belowEur,
    note: row.note,
    image: seen.get(row.id) || await skinMark(row.hash),
    maxFloat: row.maxFloat,
    paintSeed: row.paintSeed,
  })));
  return [...priceRows, ...buys];
}

async function listingMarks(userId: string): Promise<Map<string, string>> {
  const notes = await Notification.find({ userId, quoteKey: /^listing:/, image: { $nin: [null, ''] } })
    .sort({ createdAt: -1 })
    .select('quoteKey image')
    .limit(80);
  const marks = new Map<string, string>();
  for (const note of notes) {
    const identity = offerIdentity(note.quoteKey);
    if (!identity || marks.has(identity.watchId) || !note.image) continue;
    marks.set(identity.watchId, note.image);
  }
  return marks;
}

async function skinMark(hash: string): Promise<string | null> {
  const name = skinBaseName(hash);
  if (name.length < 2) return null;
  const lookup = searchSkins(name)
    .then((hits) => hits.find((hit) => hit.name === name)?.image || hits[0]?.image || null)
    .catch(() => null);
  const abandoned = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500));
  return Promise.race([lookup, abandoned]);
}

/** Quita los identificadores internos de una skin antes de enviarla (las filas sin ellos salen igual). */
function withoutSkinIds<T extends object>(row: T): Omit<T, 'hashName' | 'paintIndex'> {
  const { hashName: _hash, paintIndex: _paint, ...rest } = row as T & { hashName?: unknown; paintIndex?: unknown };
  return rest;
}

function cs2Tape(
  holdings: Parameters<typeof ownedSkins>[0],
  names: Map<string, string>,
) {
  return [...ownedSkins(holdings, names), ...gameTape('cs2')];
}

export async function marketSkinMoves(userId: string) {
  const [holdings, accounts] = await Promise.all([
    Holding.find({ userId }).sort({ name: 1 }),
    Account.find({ userId, archived: { $ne: true } }),
  ]);
  const names = new Map(accounts.map((account) => [String(account._id), account.name]));
  const moved = await withMoves(cs2Tape(holdings, names));
  return moved.map((item) => ({
    key: item.key,
    changePct: item.changePct,
    changeLabel: item.changeLabel,
    sparkline: item.sparkline,
  }));
}

function gameTape(kind: 'cs2' | 'tf2') {
  return gameRows.filter((row) => row.kind === kind).map((row) => ({
    key: row.key,
    kind: row.kind,
    name: row.name,
    symbol: kind === 'cs2' ? 'CS2' : 'TF2',
    image: row.image,
    sourceLabel: 'CSFloat',
    priceEur: row.priceEur,
    changePct: null,
    changeLabel: '24 h',
    sparkline: [] as number[],
    fetchedAt: row.fetchedAt,
    stale: Date.now() - new Date(row.fetchedAt).getTime() > 30 * 60_000,
    error: null,
  }));
}

function ownedSkins(
  holdings: { _id?: unknown; accountId?: unknown; name?: string; notes?: string | null; quoteId?: string | null; quantity?: number; unitMarketValue?: number | null; quoteImage?: string | null; quoteSource?: string | null; assetClass?: string }[],
  names: Map<string, string>,
) {
  return holdings.flatMap((holding) => {
    const account = names.get(String(holding.accountId)) || '';
    const cs2 = holding.quoteSource === 'csfloat' || /cs2|counter-strike/i.test(account);
    if (!cs2 || !(holding.quantity && holding.quantity > 0) || holding.unitMarketValue == null) return [];
    const image = holding.quoteImage && holding.quoteImage.startsWith('https://') ? holding.quoteImage : null;
    const resolved = resolveSkinLink({ name: holding.name || '', notes: holding.notes, quoteId: holding.quoteId });
    return [{
      key: `owned:${String(holding._id)}`,
      kind: 'cs2' as const,
      name: holding.name || 'Skin',
      symbol: 'CS2',
      image,
      sourceLabel: 'Tu inventario',
      priceEur: holding.unitMarketValue,
      changePct: null as number | null,
      changeLabel: 'ventas',
      sparkline: [] as number[],
      fetchedAt: new Date().toISOString(),
      stale: false,
      error: null,
      hashName: resolved?.link.marketHashName || null,
      paintIndex: resolved?.link.paintIndex ?? null,
    }];
  });
}

export async function followQuote(source: QuoteSource, externalId: string): Promise<void> {
  if (!isQuoteId(source, externalId)) throw new HttpError(400, 'Esa cotización no es válida.');
  if (source === 'coingecko') {
    const quotes = await fetchCoins([externalId]);
    if (!quotes[0]) throw new HttpError(404, 'Esa cotización no tiene precio.');
    await saveQuote(quotes[0]);
    return;
  }
  const quote = await fetchListing(externalId, await loadFx());
  if (!quote) throw new HttpError(404, 'Esa cotización no tiene precio.');
  await saveQuote(quote);
}

export async function saveAlert(
  userId: string,
  quoteKeyValue: string,
  input: { thresholdPct: number; above: number | null; below: number | null; enabled: boolean; watching?: boolean; byUser?: boolean },
) {
  const current = await Alert.findOne({ userId, quoteKey: quoteKeyValue });
  const next = current || new Alert({ userId, quoteKey: quoteKeyValue });
  if (next.thresholdPct !== input.thresholdPct) next.bandArmed = true;
  if (next.above !== input.above) next.aboveArmed = true;
  if (next.below !== input.below) next.belowArmed = true;
  next.thresholdPct = input.thresholdPct;
  next.above = input.above;
  next.below = input.below;
  next.enabled = input.enabled;
  if (input.watching) next.watching = true;
  // Configuración explícita del usuario: el aviso de porcentaje queda marcado como suyo (D050).
  if (input.byUser) next.pctSetByUser = input.thresholdPct > 0 ? new Date() : null;
  await next.save();
  return next;
}

export function marketStatus() {
  return { updatedAt: lastAttemptAt ? new Date(lastAttemptAt).toISOString() : null, warning: lastError };
}
