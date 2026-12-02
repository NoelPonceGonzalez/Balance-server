/**
 * 5.A — Servicio de Wealth. Lee lo que ya existe (cuentas, posiciones, libretas, planes, extras) con las mismas reglas
 * del Resumen (`valuePortfolio` + `cashShifts`) y añade los bienes y deudas manuales. Las escrituras van con clave de
 * idempotencia y transacción (como el resto de escrituras financieras) y solo tocan `pat_wealth_items`.
 */
import mongoose from 'mongoose';
import { Account } from '../models/Account.js';
import { Extra } from '../models/Extra.js';
import { Holding } from '../models/Holding.js';
import { Plan } from '../models/Plan.js';
import { Snapshot } from '../models/Snapshot.js';
import { User } from '../models/User.js';
import { Wallet } from '../models/Wallet.js';
import { WealthItem } from '../models/WealthItem.js';
import { HttpError } from '../http.js';
import { addDays, roundMoney, todayKey, valuePortfolio } from '../domain/finance.js';
import type { ContractMeta } from '../domain/contracts.js';
import {
  ASSET_KINDS,
  LIABILITY_KINDS,
  LIQUIDITIES,
  computeWealth,
  netWorthSeries,
  valuationProblem,
  type FinancialLine,
  type Liquidity,
  type WealthItemSnap,
  type WealthSide,
  type WealthView,
} from '../domain/wealth.js';
import { cashShifts, snapAccount, snapHolding } from './ledger.js';
import { idempotentTransaction, type IdempotencyRequest, type Outcome } from './idempotency.js';

type Session = mongoose.ClientSession;

/** Extras en monederos físicos de cripto: son activos financieros (cripto), no objetos. */
const CRYPTO_PLACES = new Set(['ledger', 'trezor', 'tangem', 'safepal', 'onekey']);

export async function userToday(userId: string): Promise<string> {
  const user = await User.findById(userId).select('timezone').lean();
  return todayKey((user as { timezone?: string } | null)?.timezone || 'Europe/Madrid');
}

type ItemDoc = {
  _id: unknown;
  side: string;
  kind: string;
  name: string;
  currency: string;
  eurPerUnit?: number | null;
  liquidity?: string | null;
  counts?: boolean;
  linkedAssetId?: unknown;
  acquisitionValue?: number | null;
  acquiredOn?: string | null;
  valuations?: { _id: unknown; value: number; date: string; note?: string; createdAt?: Date | string; supersededBy?: unknown; voided?: boolean }[];
};

export function snapItem(doc: ItemDoc): WealthItemSnap {
  return {
    id: String(doc._id),
    side: doc.side as WealthSide,
    kind: doc.kind,
    name: doc.name,
    currency: (doc.currency || 'EUR').toUpperCase(),
    eurPerUnit: doc.currency?.toUpperCase() === 'EUR' ? null : doc.eurPerUnit ?? null,
    liquidity: (doc.liquidity as Liquidity | null) || null,
    counts: doc.counts !== false,
    linkedAssetId: doc.linkedAssetId ? String(doc.linkedAssetId) : null,
    acquisitionValue: doc.acquisitionValue ?? null,
    acquiredOn: doc.acquiredOn || null,
    valuations: (doc.valuations || []).map((entry) => ({
      id: String(entry._id),
      value: entry.value,
      date: entry.date,
      note: entry.note || '',
      createdAt: new Date(entry.createdAt || 0).toISOString(),
      supersededBy: entry.supersededBy ? String(entry.supersededBy) : null,
      voided: entry.voided === true,
    })),
  };
}

/**
 * Líneas de patrimonio que ya existían, clasificadas para Wealth. Mismas cifras que el Resumen: `valuePortfolio` y los
 * apuntes de libreta (`cashShifts`). Los extras solo entran si el usuario los cuenta (mismo interruptor del Resumen).
 */
export async function financialLines(userId: string, today: string, includeExtras: boolean): Promise<{ lines: FinancialLine[]; warnings: string[] }> {
  const [accounts, holdingDocs, wallets, plans, extras] = await Promise.all([
    Account.find({ userId, archived: { $ne: true } }).lean(),
    Holding.find({ userId }).lean(),
    Wallet.find({ userId }).lean(),
    Plan.find({ userId, kind: { $in: ['liquidez', 'patrimonio'] } }).lean(),
    includeExtras ? Extra.find({ userId }).lean() : Promise.resolve([]),
  ]);
  const accountIds = new Set(accounts.map((account) => String(account._id)));
  const holdings = holdingDocs.filter((item) => accountIds.has(String(item.accountId)));
  const portfolio = valuePortfolio(accounts.map(snapAccount), holdings.map(snapHolding));
  const { shifts } = cashShifts(accounts, wallets, plans.filter((plan) => plan.kind === 'liquidez'), today);
  // Efectivo reservado: cuentas en euros enlazadas a un plan de ahorro (objetivo). Cada cuenta cuenta una vez.
  const reserved = new Set<string>();
  for (const plan of plans) {
    if (plan.kind !== 'patrimonio') continue;
    for (const id of plan.linkedAccountIds || []) reserved.add(String(id));
  }
  const accountOf = new Map(accounts.map((account) => [String(account._id), account]));
  const holdingOf = new Map(holdings.map((holding) => [String(holding._id), holding]));
  const lines: FinancialLine[] = [];
  for (const line of portfolio.lines) {
    const account = accountOf.get(line.accountId);
    if (!account) continue;
    const isCash = line.key.startsWith('cash:');
    const holding = isCash ? null : holdingOf.get(line.key.slice(2));
    if (!isCash && holding && holding.quantity <= 0) continue;
    const shift = isCash && line.eur != null ? shifts.get(line.accountId) || 0 : 0;
    const eur = line.eur == null ? null : roundMoney(line.eur + shift);
    if (isCash && eur === 0) continue;
    const bucket = line.bucket === 'excluded' ? (holding?.assetClass === 'crypto' ? 'crypto' : holding?.assetClass === 'personal_good' ? 'personal' : isCash ? (account.kind === 'bank' || account.kind === 'cash' || account.tracking === 'positions' ? 'available' : 'invested') : 'invested') : line.bucket;
    const personal = bucket === 'personal';
    const cashLike = bucket === 'available';
    lines.push({
      key: line.key,
      label: isCash ? `${account.name} · efectivo` : line.label,
      location: account.name,
      eur,
      currency: (holding?.currency || account.currency || 'EUR').toUpperCase(),
      liquidity: personal ? 'illiquid' : cashLike ? (reserved.has(line.accountId) ? 'reserved' : 'available') : 'marketable',
      cls: personal ? 'goods' : cashLike ? 'cash' : bucket === 'crypto' ? 'crypto' : 'investments',
      financial: !personal,
      origin: isCash ? 'ledger' : holding?.priceSource === 'market' ? 'market' : 'manual',
      missing: eur == null ? `${line.label}: ${line.note || 'sin valor en euros'}` : undefined,
    });
  }
  for (const extra of extras as { _id: unknown; name: string; place: string; valueEur: number; counts?: boolean }[]) {
    if (extra.counts === false) continue;
    const crypto = CRYPTO_PLACES.has(extra.place);
    lines.push({
      key: `extra:${String(extra._id)}`,
      label: extra.name,
      location: 'Extras',
      eur: Number.isFinite(extra.valueEur) ? roundMoney(extra.valueEur) : null,
      currency: 'EUR',
      liquidity: crypto ? 'marketable' : 'illiquid',
      cls: crypto ? 'crypto' : 'extras',
      financial: crypto,
      origin: 'manual',
    });
  }
  return { lines, warnings: portfolio.warnings };
}

export interface WealthContract {
  meta: ContractMeta;
  extrasIncluded: boolean;
  view: WealthView;
  warnings: string[];
}

export async function wealthContract(userId: string, includeExtras: boolean): Promise<WealthContract> {
  const today = await userToday(userId);
  const [{ lines, warnings }, items] = await Promise.all([
    financialLines(userId, today, includeExtras),
    WealthItem.find({ userId, archived: { $ne: true } }).lean(),
  ]);
  const view = computeWealth({ financial: lines, items: items.map((doc) => snapItem(doc as ItemDoc)), today });
  return { meta: { scope: 'wealth', asOf: today, currency: 'EUR' }, extrasIncluded: includeExtras, view, warnings };
}

export async function wealthSeries(userId: string, days: number) {
  const today = await userToday(userId);
  const from = addDays(today, -Math.min(730, Math.max(7, Math.round(days))));
  const [snapshots, items] = await Promise.all([
    Snapshot.find({ userId, day: { $gte: from, $lte: today } }).sort({ day: 1 }).select('day valuedEur netWorthEur complete').lean(),
    WealthItem.find({ userId, archived: { $ne: true } }).lean(),
  ]);
  const points = netWorthSeries(
    snapshots.map((row) => ({ day: row.day, financialEur: row.valuedEur ?? null, complete: row.complete === true })),
    items.map((doc) => snapItem(doc as ItemDoc)),
    today,
  );
  return {
    meta: { scope: 'wealth.series', asOf: today, currency: 'EUR' } as ContractMeta,
    /** Las fotos diarias del Resumen (sin extras) más bienes y deudas por su valoración de cada día. */
    basis: 'snapshots-without-extras',
    points,
  };
}

/* ───────────── Escrituras ───────────── */

export interface ItemInput {
  side?: WealthSide;
  kind?: string;
  name?: string;
  currency?: string;
  eurPerUnit?: number | null;
  liquidity?: Liquidity | null;
  counts?: boolean;
  linkedAssetId?: string | null;
  acquisitionValue?: number | null;
  acquiredOn?: string | null;
  notes?: string;
  /** Valor inicial (opcional) al crear: es la primera valoración. */
  value?: number | null;
  valueDate?: string | null;
}

export function kindAllowed(side: WealthSide, kind: string): boolean {
  return side === 'asset' ? (ASSET_KINDS as readonly string[]).includes(kind) : (LIABILITY_KINDS as readonly string[]).includes(kind);
}

async function assertLinkable(session: Session, userId: string, linkedAssetId: string | null | undefined, selfId?: string) {
  if (!linkedAssetId) return;
  if (selfId && linkedAssetId === selfId) throw new HttpError(400, 'Una deuda no puede financiarse a sí misma.');
  const asset = await WealthItem.findOne({ _id: linkedAssetId, userId, side: 'asset', archived: { $ne: true } }).session(session).lean();
  if (!asset) throw new HttpError(400, 'Ese bien no existe o está archivado.');
}

function assertCurrency(currency: string, eurPerUnit: number | null | undefined) {
  if (currency !== 'EUR' && eurPerUnit != null && !(eurPerUnit > 0)) throw new HttpError(400, 'El tipo de cambio tiene que ser mayor que cero.');
}

export async function createItemOnce(userId: string, input: ItemInput, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  const today = await userToday(userId);
  return idempotentTransaction(userId, idem, 201, async (session) => {
    const side = input.side as WealthSide;
    if (side !== 'asset' && side !== 'liability') throw new HttpError(400, 'Di si es un bien o una deuda.');
    if (!input.kind || !kindAllowed(side, input.kind)) throw new HttpError(400, 'Elige un tipo de la lista.');
    const currency = (input.currency || 'EUR').toUpperCase();
    assertCurrency(currency, input.eurPerUnit);
    if (side === 'liability') await assertLinkable(session, userId, input.linkedAssetId);
    if (input.liquidity && (side !== 'asset' || !LIQUIDITIES.includes(input.liquidity))) throw new HttpError(400, 'La liquidez no es válida.');
    const valuations = [];
    if (input.value != null) {
      const date = input.valueDate || today;
      const problem = valuationProblem(side, input.value, date, today);
      if (problem) throw new HttpError(400, problem, 'invalid_valuation');
      valuations.push({ value: roundMoney(input.value), date, note: 'Valor inicial' });
    }
    if (input.acquiredOn && input.acquiredOn > today) throw new HttpError(400, 'La fecha de adquisición no puede ser futura.');
    const [doc] = await WealthItem.create(
      [
        {
          userId,
          side,
          kind: input.kind,
          name: input.name,
          currency,
          eurPerUnit: currency === 'EUR' ? null : input.eurPerUnit ?? null,
          liquidity: side === 'asset' ? input.liquidity || null : null,
          counts: input.counts !== false,
          linkedAssetId: side === 'liability' ? input.linkedAssetId || null : null,
          acquisitionValue: side === 'asset' ? input.acquisitionValue ?? null : null,
          acquiredOn: input.acquiredOn || '',
          notes: input.notes || '',
          valuations,
        },
      ],
      { session },
    );
    return { id: String(doc._id) };
  });
}

const EDITABLE: (keyof ItemInput)[] = ['name', 'kind', 'currency', 'eurPerUnit', 'liquidity', 'counts', 'linkedAssetId', 'acquisitionValue', 'acquiredOn', 'notes'];

export async function updateItemOnce(userId: string, id: string, input: ItemInput, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  const today = await userToday(userId);
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const item = await WealthItem.findOne({ _id: id, userId }).session(session);
    if (!item) throw new HttpError(404, 'Ese bien o deuda no existe.');
    if (item.archived) throw new HttpError(400, 'Está archivado. Recupéralo antes de cambiarlo.');
    const side = item.side as WealthSide;
    if (input.kind != null && !kindAllowed(side, input.kind)) throw new HttpError(400, 'Elige un tipo de la lista.');
    const currency = (input.currency ?? item.currency).toUpperCase();
    assertCurrency(currency, input.eurPerUnit ?? item.eurPerUnit);
    if (input.linkedAssetId !== undefined) {
      if (side !== 'liability' && input.linkedAssetId) throw new HttpError(400, 'Solo una deuda puede financiar un bien.');
      await assertLinkable(session, userId, input.linkedAssetId, id);
    }
    if (input.liquidity && (side !== 'asset' || !LIQUIDITIES.includes(input.liquidity))) throw new HttpError(400, 'La liquidez no es válida.');
    if (input.acquiredOn && input.acquiredOn > today) throw new HttpError(400, 'La fecha de adquisición no puede ser futura.');
    const now = new Date();
    for (const field of EDITABLE) {
      if (input[field] === undefined) continue;
      let next = input[field] as unknown;
      if (field === 'currency') next = currency;
      if (field === 'acquiredOn') next = next || '';
      if (field === 'linkedAssetId') next = next || null;
      const before = (item.get(field) as unknown) ?? null;
      const same = String(before ?? '') === String(next ?? '');
      if (same) continue;
      item.changes.push({ at: now, field, from: before, to: next });
      item.set(field, next);
    }
    if (currency === 'EUR') item.eurPerUnit = null;
    await item.save({ session });
    return { id };
  });
}

export async function addValuationOnce(userId: string, id: string, input: { value: number; date?: string; note?: string }, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string; valuationId: string }>> {
  const today = await userToday(userId);
  return idempotentTransaction(userId, idem, 201, async (session) => {
    const item = await WealthItem.findOne({ _id: id, userId }).session(session);
    if (!item) throw new HttpError(404, 'Ese bien o deuda no existe.');
    if (item.archived) throw new HttpError(400, 'Está archivado. Recupéralo antes de valorarlo.');
    const date = input.date || today;
    const problem = valuationProblem(item.side as WealthSide, input.value, date, today);
    if (problem) throw new HttpError(400, problem, 'invalid_valuation');
    item.valuations.push({ value: roundMoney(input.value), date, note: input.note || '' });
    await item.save({ session });
    return { id, valuationId: String(item.valuations[item.valuations.length - 1]._id) };
  });
}

/** Corregir = otra valoración que sustituye a la elegida (la original queda en la traza). */
export async function correctValuationOnce(
  userId: string,
  id: string,
  valuationId: string,
  input: { value: number; date?: string; note?: string },
  idem: IdempotencyRequest | null,
): Promise<Outcome<{ id: string; valuationId: string }>> {
  const today = await userToday(userId);
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const item = await WealthItem.findOne({ _id: id, userId }).session(session);
    if (!item) throw new HttpError(404, 'Ese bien o deuda no existe.');
    const original = item.valuations.id(valuationId);
    if (!original || original.voided || original.supersededBy) throw new HttpError(409, 'Esa valoración ya no está vigente.', 'valuation_not_current');
    const date = input.date || original.date;
    const problem = valuationProblem(item.side as WealthSide, input.value, date, today);
    if (problem) throw new HttpError(400, problem, 'invalid_valuation');
    item.valuations.push({ value: roundMoney(input.value), date, note: input.note || `Corrige la del ${original.date}` });
    const replacement = item.valuations[item.valuations.length - 1];
    original.supersededBy = replacement._id;
    await item.save({ session });
    return { id, valuationId: String(replacement._id) };
  });
}

export async function voidValuationOnce(userId: string, id: string, valuationId: string, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const item = await WealthItem.findOne({ _id: id, userId }).session(session);
    if (!item) throw new HttpError(404, 'Ese bien o deuda no existe.');
    const entry = item.valuations.id(valuationId);
    if (!entry || entry.supersededBy) throw new HttpError(409, 'Esa valoración ya no está vigente.', 'valuation_not_current');
    if (!entry.voided) {
      entry.voided = true;
      entry.voidedAt = new Date();
      await item.save({ session });
    }
    return { id };
  });
}

/** Archivar (no borrar): sale del patrimonio, conserva sus valoraciones y lo enlazado sigue explicándose. */
export async function archiveItemOnce(userId: string, id: string, archived: boolean, idem: IdempotencyRequest | null): Promise<Outcome<{ id: string }>> {
  return idempotentTransaction(userId, idem, 200, async (session) => {
    const item = await WealthItem.findOne({ _id: id, userId }).session(session);
    if (!item) throw new HttpError(404, 'Ese bien o deuda no existe.');
    if (item.archived !== archived) {
      item.changes.push({ at: new Date(), field: 'archived', from: item.archived, to: archived });
      item.archived = archived;
      await item.save({ session });
    }
    return { id };
  });
}

export async function listItems(userId: string, archived: boolean) {
  const docs = await WealthItem.find({ userId, archived }).sort({ side: 1, createdAt: 1 }).lean();
  return docs.map((doc) => ({
    ...snapItem(doc as ItemDoc),
    notes: doc.notes || '',
    archived: doc.archived === true,
    changes: (doc.changes || []).map((row) => ({ at: new Date(row.at).toISOString(), field: row.field, from: row.from ?? null, to: row.to ?? null })),
  }));
}
