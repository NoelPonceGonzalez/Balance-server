/**
 * 5.H.2 — Periodo informativo de un movimiento agrupado («la compra de esta semana», «gasolina del mes»).
 *
 * Regla (D-5H-1): el movimiento tiene UNA fecha contable (`date`), la que eligió el usuario; es la que usan
 * saldos, resúmenes, filtros, informes y exportaciones, igual que cualquier otro movimiento. El periodo solo
 * describe qué tramo resume: no reparte el importe entre días, no crea movimientos y no repite nada.
 * La fecha contable no puede ser anterior al inicio del periodo (no se paga lo que aún no empezó); sí puede
 * caer dentro (semana en curso) o después (se apunta tarde).
 */
export type PeriodKind = 'week' | 'month' | 'custom';

export interface MovementPeriod {
  kind: PeriodKind;
  from: string;
  to: string;
}

export const PERIOD_KINDS: PeriodKind[] = ['week', 'month', 'custom'];
export const CUSTOM_MAX_DAYS = 366;
export const PERIOD_TYPES = new Set(['income', 'expense']);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function utc(day: string): number | null {
  if (!DAY.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const at = Date.UTC(y, m - 1, d);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return at;
}

/** Días naturales del periodo, ambos extremos incluidos; null si alguna fecha no existe. */
export function periodDays(from: string, to: string): number | null {
  const a = utc(from);
  const b = utc(to);
  if (a == null || b == null) return null;
  return Math.round((b - a) / 86_400_000) + 1;
}

function lastOfMonth(day: string): string {
  const [y, m] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${day.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

/** Motivo por el que el periodo no vale (texto para el usuario), o null si vale. */
export function periodProblem(period: MovementPeriod, date: string, type: string): string | null {
  if (!PERIOD_TYPES.has(type)) return 'Solo un ingreso o un gasto puede resumir un periodo.';
  if (!PERIOD_KINDS.includes(period.kind)) return 'El periodo tiene que ser una semana, un mes o unas fechas.';
  const days = periodDays(period.from, period.to);
  if (days == null) return 'Las fechas del periodo no son válidas.';
  if (days < 1) return 'El periodo tiene que empezar antes de terminar.';
  if (period.kind === 'week' && days !== 7) return 'Una semana son 7 días.';
  if (period.kind === 'month' && (!period.from.endsWith('-01') || period.to !== lastOfMonth(period.from))) return 'El mes tiene que ir del día 1 al último día.';
  if (period.kind === 'custom' && days > CUSTOM_MAX_DAYS) return 'El periodo no puede pasar de un año.';
  if (utc(date) == null) return 'La fecha contable no es válida.';
  if (date < period.from) return 'La fecha contable no puede ser anterior al inicio del periodo.';
  return null;
}

export function periodsOverlap(a: Pick<MovementPeriod, 'from' | 'to'>, b: Pick<MovementPeriod, 'from' | 'to'>): boolean {
  return a.from <= b.to && b.from <= a.to;
}
