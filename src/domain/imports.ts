/**
 * 5.E (B.8–B.10) — Reglas puras de la importación por lotes: identidad de fila, clases de duplicado y por qué
 * no se puede deshacer un lote. Sin base de datos: el servicio las aplica dentro de su transacción.
 */
import { movementFingerprint, roundMoney } from './finance.js';

export const IMPORT_TYPES = ['income', 'expense'] as const;
export type ImportType = (typeof IMPORT_TYPES)[number];
export const IMPORT_FILE_KINDS = ['csv', 'xlsx', 'pdf', 'other'] as const;
/** Filas por lote atómico. Más filas: el cliente lo parte en lotes con permiso explícito del usuario. */
export const IMPORT_BATCH_MAX = 500;

export interface ImportCandidate {
  row: number;
  date: string;
  /** Siempre positivo: el tipo lo eligió el usuario, no el signo. */
  amount: number;
  type: ImportType;
  description: string;
  currency: string;
  category?: string;
  externalId?: string | null;
}

export interface ExistingMove {
  id: string;
  type: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  fingerprint: string;
  importKey?: string | null;
  period?: { from: string; to: string } | null;
}

export type DuplicateClass = 'new' | 'external_id' | 'same_file' | 'exact' | 'grouped_overlap' | 'possible' | 'repeated';

export interface RowVerdict {
  row: number;
  kind: DuplicateClass;
  /** Movimientos ya apuntados con los que choca (vacío en «new» y «repeated»). */
  matches: string[];
  /** Filas del mismo lote con las que se repite. */
  sameBatch: number[];
  /** Si guardar esta fila exige confirmación explícita (o es imposible: external_id / same_file). */
  blocked: boolean;
  needsConfirm: boolean;
}

/** Identidad estable: el id del banco si lo hay; si no, el archivo (hash) y la fila. */
export function importKeyOf(accountId: string, fileHash: string, row: number, externalId?: string | null): string {
  const external = (externalId || '').trim().toLowerCase();
  return external ? `ext:${accountId}:${external}` : `file:${accountId}:${fileHash}:${row}`;
}

export function fingerprintOf(accountId: string, candidate: ImportCandidate): string {
  return movementFingerprint({ accountId, type: candidate.type, date: candidate.date, amount: candidate.amount, currency: candidate.currency, description: candidate.description });
}

const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;

/**
 * Clase de cada fila frente a lo ya apuntado en esa cuenta y al resto del lote. Orden de gravedad:
 * external_id / same_file (ya importada: no se puede repetir) > exact (mismo movimiento: confirmar) >
 * grouped_overlap (un gasto agrupado ya cubre esa fecha: confirmar) > possible (mismo importe ±2 días: aviso) >
 * repeated (igual a otra fila del lote: aviso, puede ser real, p. ej. dos cafés) > new.
 */
export function classifyRows(accountId: string, fileHash: string, rows: ImportCandidate[], existing: ExistingMove[]): RowVerdict[] {
  const byKey = new Map<string, string>();
  const byPrint = new Map<string, string[]>();
  for (const move of existing) {
    if (move.importKey) byKey.set(move.importKey, move.id);
    byPrint.set(move.fingerprint, [...(byPrint.get(move.fingerprint) || []), move.id]);
  }
  const batchPrints = new Map<string, number[]>();
  for (const row of rows) {
    const print = fingerprintOf(accountId, row);
    batchPrints.set(print, [...(batchPrints.get(print) || []), row.row]);
  }
  return rows.map((row) => {
    const key = importKeyOf(accountId, fileHash, row.row, row.externalId);
    const print = fingerprintOf(accountId, row);
    const sameBatch = (batchPrints.get(print) || []).filter((other) => other !== row.row);
    const verdict = (kind: DuplicateClass, matches: string[] = []): RowVerdict => ({
      row: row.row,
      kind,
      matches,
      sameBatch,
      blocked: kind === 'external_id' || kind === 'same_file',
      needsConfirm: kind === 'exact' || kind === 'grouped_overlap',
    });
    const keyed = byKey.get(key);
    if (keyed) return verdict(key.startsWith('ext:') ? 'external_id' : 'same_file', [keyed]);
    const exact = byPrint.get(print);
    if (exact?.length) return verdict('exact', exact);
    const grouped = existing.filter((move) => move.period && move.type === row.type && move.currency === row.currency && move.period.from <= row.date && move.period.to >= row.date);
    if (grouped.length) return verdict('grouped_overlap', grouped.map((move) => move.id));
    const near = existing.filter((move) => move.type === row.type && move.currency === row.currency && roundMoney(move.amount) === roundMoney(row.amount) && dayDiff(move.date, row.date) <= 2);
    if (near.length) return verdict('possible', near.map((move) => move.id));
    return verdict(sameBatch.length ? 'repeated' : 'new');
  });
}

/** Problemas de forma del lote (antes de tocar nada). Vacío = se puede intentar. */
export function batchProblems(rows: ImportCandidate[], accountId: string, fileHash: string): string[] {
  const problems: string[] = [];
  if (!rows.length) problems.push('No hay filas que importar.');
  if (rows.length > IMPORT_BATCH_MAX) problems.push(`Un lote admite como mucho ${IMPORT_BATCH_MAX} filas.`);
  const seenRows = new Set<number>();
  const seenKeys = new Map<string, number>();
  for (const row of rows) {
    if (seenRows.has(row.row)) problems.push(`La fila ${row.row} está repetida en el lote.`);
    seenRows.add(row.row);
    const key = importKeyOf(accountId, fileHash, row.row, row.externalId);
    const first = seenKeys.get(key);
    if (first != null) problems.push(`Las filas ${first} y ${row.row} tienen el mismo identificador del banco.`);
    else seenKeys.set(key, row.row);
  }
  return problems;
}

export interface ImportedMoveState {
  id: string;
  /** Huella al importar. */
  fingerprint: string;
  /** Estado actual (null = ya no existe). */
  current: { fingerprint: string; accountId: string; receiptId?: string | null; limitOrderId?: string | null } | null;
  /** Lo referencian planes (aportaciones, compras marcadas) u otros registros. */
  referencedBy: string[];
}

/** Por qué no se puede deshacer un lote; vacío = se puede, entero y en una transacción. */
export function undoProblems(status: string, moves: ImportedMoveState[]): string[] {
  if (status === 'undone') return ['Este lote ya se deshizo.'];
  if (status !== 'applied') return ['Este lote no llegó a guardarse: no hay nada que deshacer.'];
  const problems: string[] = [];
  for (const move of moves) {
    if (!move.current) { problems.push('Uno de sus movimientos ya se borró a mano: revisa el lote movimiento a movimiento.'); continue; }
    if (move.current.fingerprint !== move.fingerprint) problems.push('Uno de sus movimientos se editó después de importarlo.');
    if (move.current.receiptId) problems.push('Uno de sus movimientos tiene un tique asociado.');
    if (move.current.limitOrderId) problems.push('Uno de sus movimientos salió de una orden límite.');
    for (const ref of move.referencedBy) problems.push(`Uno de sus movimientos lo usa ${ref}.`);
  }
  return [...new Set(problems)];
}
