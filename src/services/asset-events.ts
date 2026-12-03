import { Account } from '../models/Account.js';
import { Holding } from '../models/Holding.js';
import { Alert } from '../models/Alert.js';
import { Follow } from '../models/Follow.js';
import { Notification } from '../models/Notification.js';
import { Plan } from '../models/Plan.js';
import { Quote } from '../models/Quote.js';
import { User } from '../models/User.js';
import { ipoNotices, moveWorthTelling, readIpoCalendar, type AssetBook, type IpoRow } from '../domain/events.js';
import { INVEST_ASSETS } from '../domain/invest.js';
import { todayKey } from '../domain/finance.js';
import { followBook, planMoves, type Followed } from '../domain/follow.js';
import { sendToUser } from './push.js';
import { amountFormat } from '../domain/money-text.js';

const GAP_MS = 30 * 60_000;
const FRESH_MS = 6 * 60 * 60_000;
let lastRun = 0;
let running: Promise<void> | null = null;

type Book = AssetBook;
type FollowMap = Map<string, Map<string, Followed>>;

function money(value: number | null): string {
  if (value == null) return '—';
  return amountFormat({ style: 'currency', currency: 'EUR', maximumFractionDigits: value >= 100 ? 0 : 2 }).format(value);
}

function signedPct(value: number): string {
  const abs = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(value));
  return `${value > 0 ? '+' : '−'}${abs} %`;
}

async function calendar(): Promise<IpoRow[]> {
  const today = todayKey('Europe/Madrid');
  const [year, month] = today.split('-').map(Number);
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  const months = [{ year, month }, next];
  const rows: IpoRow[] = [];
  for (const item of months) {
    const response = await fetch(`https://api.nasdaq.com/api/ipo/calendar?date=${item.year}-${String(item.month).padStart(2, '0')}`, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) continue;
    rows.push(...readIpoCalendar(await response.json()));
  }
  return rows;
}

async function books(): Promise<{ owned: Map<string, Book>; follow: FollowMap }> {
  const holdings = await Holding.find({
    assetClass: { $in: ['crypto', 'stock', 'etf'] },
    quantity: { $gt: 0 },
  }).select('userId accountId name symbol assetClass quoteKey quantity followMarket');
  // Una posición en una cuenta archivada ya no es «tu cartera» (Mercado tampoco la enseña).
  const accountIds = [...new Set(holdings.map((holding) => String(holding.accountId)))];
  const archived = new Set(
    accountIds.length
      ? (await Account.find({ _id: { $in: accountIds }, archived: true }).select('_id')).map((account) => String(account._id))
      : [],
  );
  const follows = await Follow.find({}).select('userId quoteKey');
  const plans = await Plan.find({ kind: 'inversion', 'buys.done': false }).select('userId buys.asset');
  const byUser = new Map<string, Book>();
  const bookFor = (userId: string) => {
    const current = byUser.get(userId);
    if (current) return current;
    const created: Book = { crypto: [], listed: [] };
    byUser.set(userId, created);
    return created;
  };
  for (const holding of holdings) {
    if (archived.has(String(holding.accountId))) continue;
    const book = bookFor(String(holding.userId));
    const name = holding.name || holding.symbol || 'Un activo';
    if (holding.assetClass === 'crypto' && !book.crypto.includes(name)) book.crypto.push(name);
    if ((holding.assetClass === 'stock' || holding.assetClass === 'etf') && !book.listed.includes(name)) book.listed.push(name);
  }
  // Seguimiento (contrato 2026-11-27): posiciones vivas + estrellas, un activo una vez por usuario.
  const follow = followBook(
    holdings.map((holding) => ({
      userId: String(holding.userId),
      accountId: String(holding.accountId),
      quoteKey: holding.quoteKey,
      quantity: holding.quantity,
      assetClass: holding.assetClass,
      name: holding.name || holding.symbol || 'Un activo',
      followMarket: holding.followMarket,
    })),
    archived,
    follows.map((row) => ({ userId: String(row.userId), quoteKey: row.quoteKey })),
  );
  for (const plan of plans) {
    const book = bookFor(String(plan.userId));
    for (const buy of plan.buys || []) {
      if (buy.done) continue;
      const name = INVEST_ASSETS[buy.asset];
      if (name && !book.crypto.includes(name)) book.crypto.push(name);
    }
  }
  return { owned: byUser, follow };
}

async function tell(userId: string, notice: { key: string; title: string; body: string; direction: 'up' | 'down'; changePct?: number | null; priceEur?: number | null; image?: string | null }): Promise<void> {
  if (await Notification.exists({ userId, quoteKey: notice.key })) return;
  await Notification.create({
    userId,
    quoteKey: notice.key,
    title: notice.title,
    body: notice.body,
    direction: notice.direction,
    changePct: notice.changePct ?? null,
    priceEur: notice.priceEur ?? null,
    image: notice.image || null,
  });
  void sendToUser(userId, { title: notice.title, body: notice.body, url: '/', image: notice.image, tag: notice.key }).catch(() => undefined);
}

/**
 * Avisos de «se mueve mucho» para lo que cada usuario tiene o sigue con estrella. Mismos umbrales, límite y
 * clave por día que antes; ahora con una consulta de cotizaciones y otra de avisos para todos los usuarios
 * (antes, una por usuario y otra por activo).
 */
async function tellMoves(follow: FollowMap, todayOf: (userId: string) => string): Promise<void> {
  const keys = [...new Set([...follow.values()].flatMap((mine) => [...mine.keys()]))];
  if (!keys.length) return;
  const [quotes, bands] = await Promise.all([
    Quote.find({ key: { $in: keys } }).select('key name priceEur changePct fetchedAt error image'),
    Alert.find({ quoteKey: { $in: keys }, enabled: { $ne: false }, watching: true, thresholdPct: { $gt: 0 } }).select('userId quoteKey thresholdPct'),
  ]);
  const byKey = new Map(quotes.map((quote) => [quote.key, {
    name: quote.name,
    priceEur: quote.priceEur ?? null,
    changePct: quote.changePct ?? null,
    fetchedAt: quote.fetchedAt,
    error: quote.error ?? null,
    image: quote.image ?? null,
  }]));
  const band = new Map(bands.map((alert) => [`${String(alert.userId)}|${alert.quoteKey}`, alert.thresholdPct]));
  const notices = planMoves({
    book: follow,
    quotes: byKey,
    // Si su aviso de porcentaje ya cubre este movimiento, no se repite.
    covered: (userId, quoteKey, change) => (band.get(`${userId}|${quoteKey}`) ?? Infinity) <= Math.abs(change),
    todayOf,
    worth: moveWorthTelling,
    now: Date.now(),
    freshMs: FRESH_MS,
    money,
    signedPct,
  });
  for (const notice of notices) {
    await tell(notice.userId, {
      key: notice.key,
      title: notice.title,
      body: notice.body,
      direction: notice.direction,
      changePct: notice.changePct,
      priceEur: notice.priceEur,
      image: notice.image,
    });
  }
}

async function run(): Promise<void> {
  const { owned, follow } = await books();
  const userIds = [...new Set([...owned.keys(), ...follow.keys()])];
  if (!userIds.length) return;
  const users = await User.find({ _id: { $in: userIds } }).select('timezone');
  const zone = new Map(users.map((user) => [String(user._id), user.timezone || 'Europe/Madrid']));
  let listings: IpoRow[] = [];
  try {
    listings = await calendar();
  } catch (error) {
    console.error('salidas a bolsa', error instanceof Error ? error.message : error);
  }
  await tellMoves(follow, (userId) => todayKey(zone.get(userId) || 'Europe/Madrid'));
  for (const [userId, book] of owned) {
    const today = todayKey(zone.get(userId) || 'Europe/Madrid');
    for (const notice of ipoNotices(listings, book, today)) {
      await tell(userId, { ...notice, direction: 'down' });
    }
  }
}

/** Avisos solos: un activo tuyo se mueve con fuerza, o una salida a bolsa grande puede moverlo. */
export function checkAssetEvents(): Promise<void> {
  if (Date.now() - lastRun < GAP_MS) return Promise.resolve();
  if (running) return running;
  lastRun = Date.now();
  running = run().finally(() => { running = null; });
  return running;
}
