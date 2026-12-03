/**
 * MACROFASE 05 (F) — Periodos de los informes. Todo en días del calendario del usuario (YYYY-MM-DD ya en su zona
 * horaria: `userToday` la aplica). Semanas de lunes a domingo. Un periodo en curso se marca como parcial y se compara
 * con los mismos días del periodo anterior; nunca se extrapola.
 */
import { monthBounds, shiftMonth } from '../../domain/personal-finance.js';

export type ReportKind = 'weekly' | 'monthly' | 'annual' | 'investments' | 'custom';
export const REPORT_KINDS: ReportKind[] = ['weekly', 'monthly', 'annual', 'investments', 'custom'];

export interface ReportPeriod {
  kind: ReportKind;
  from: string;
  to: string;
  days: number;
  label: string;
  /** El periodo incluye hoy o días futuros: los datos de los días que faltan no existen todavía. */
  partial: boolean;
  /** Días ya transcurridos (hasta hoy incluido). */
  elapsedDays: number;
  /** Periodo anterior comparable (mismos días transcurridos si el actual es parcial). */
  previous: { from: string; to: string; label: string } | null;
  /** Mismo mes del año anterior (solo informes mensuales). */
  lastYear: { from: string; to: string; label: string } | null;
}

export interface PeriodParams {
  /** Semanal: cualquier día de la semana (YYYY-MM-DD). */
  week?: string;
  /** Mensual: YYYY-MM. */
  month?: string;
  /** Anual: YYYY. */
  year?: string | number;
  /** Inversiones: días hacia atrás (30, 90, 365 o 730). */
  days?: number;
  /** Personalizado. */
  from?: string;
  to?: string;
}

export class PeriodError extends Error {}

const DAY = 86_400_000;
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(day: string, delta: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
}

function validDay(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Lunes de la semana del día dado. */
export function mondayOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

export function dayLabel(day: string, withYear = true): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} de ${MONTHS[m - 1]}${withYear ? ` de ${y}` : ''}`;
}

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const name = MONTHS[m - 1];
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} de ${y}`;
}

function rangeLabel(from: string, to: string): string {
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `Del ${dayLabel(from, !sameYear)} al ${dayLabel(to)}`;
}

function weekLabel(from: string, to: string): string {
  return `Semana del ${dayLabel(from, from.slice(0, 4) !== to.slice(0, 4))} al ${dayLabel(to)}`;
}

function elapsed(from: string, to: string, today: string): number {
  if (today < from) return 0;
  return daysBetween(from, today < to ? today : to);
}

/** Recorta el anterior a los mismos días transcurridos si el actual está en curso. */
function previousOf(from: string, to: string, prevFrom: string, prevTo: string, today: string, label: (f: string, t: string) => string) {
  const partial = today <= to;
  if (!partial) return { from: prevFrom, to: prevTo, label: label(prevFrom, prevTo) };
  const days = elapsed(from, to, today);
  const cut = addDays(prevFrom, Math.max(0, days - 1));
  const end = cut < prevTo ? cut : prevTo;
  return { from: prevFrom, to: end, label: `${label(prevFrom, prevTo)} (mismos días)` };
}

export function resolvePeriod(kind: ReportKind, params: PeriodParams, today: string): ReportPeriod {
  if (!REPORT_KINDS.includes(kind)) throw new PeriodError('Tipo de informe desconocido.');
  if (kind === 'weekly') {
    const anchor = params.week ?? addDays(mondayOf(today), -7);
    if (!validDay(anchor)) throw new PeriodError('Semana no válida (usa una fecha AAAA-MM-DD).');
    const from = mondayOf(anchor);
    if (from > today) throw new PeriodError('Esa semana todavía no ha empezado.');
    const to = addDays(from, 6);
    const prevFrom = addDays(from, -7);
    return {
      kind, from, to, days: 7, label: weekLabel(from, to), partial: today <= to, elapsedDays: elapsed(from, to, today),
      previous: previousOf(from, to, prevFrom, addDays(prevFrom, 6), today, weekLabel), lastYear: null,
    };
  }
  if (kind === 'monthly') {
    const month = params.month ?? shiftMonth(today.slice(0, 7), -1);
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new PeriodError('Mes no válido (usa AAAA-MM).');
    if (month > today.slice(0, 7)) throw new PeriodError('Ese mes todavía no ha empezado.');
    const { from, to, days } = monthBounds(month);
    const prev = shiftMonth(month, -1);
    const prevBounds = monthBounds(prev);
    const ly = shiftMonth(month, -12);
    const lyBounds = monthBounds(ly);
    return {
      kind, from, to, days, label: monthLabel(month), partial: today <= to, elapsedDays: elapsed(from, to, today),
      previous: previousOf(from, to, prevBounds.from, prevBounds.to, today, (f) => monthLabel(f.slice(0, 7))),
      lastYear: previousOf(from, to, lyBounds.from, lyBounds.to, today, (f) => monthLabel(f.slice(0, 7))),
    };
  }
  if (kind === 'annual') {
    const raw = params.year ?? today.slice(0, 4);
    const year = String(raw);
    if (!/^\d{4}$/.test(year) || Number(year) < 1990) throw new PeriodError('Año no válido.');
    if (year > today.slice(0, 4)) throw new PeriodError('Ese año todavía no ha empezado.');
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const prevYear = String(Number(year) - 1);
    return {
      kind, from, to, days: daysBetween(from, to), label: `Año ${year}${today <= to ? ' (hasta hoy)' : ''}`, partial: today <= to, elapsedDays: elapsed(from, to, today),
      previous: previousOf(from, to, `${prevYear}-01-01`, `${prevYear}-12-31`, today, (f) => `Año ${f.slice(0, 4)}`), lastYear: null,
    };
  }
  if (kind === 'investments') {
    const days = [30, 90, 365, 730].includes(Number(params.days)) ? Number(params.days) : 365;
    const from = addDays(today, -(days - 1));
    return { kind, from, to: today, days, label: `Últimos ${days} días (${rangeLabel(from, today).toLowerCase()})`, partial: true, elapsedDays: days, previous: null, lastYear: null };
  }
  const from = params.from;
  const to = params.to;
  if (!validDay(from) || !validDay(to)) throw new PeriodError('Fechas no válidas (usa AAAA-MM-DD).');
  if (from > to) throw new PeriodError('La fecha de inicio es posterior a la de fin.');
  if (from > today) throw new PeriodError('El periodo todavía no ha empezado.');
  const days = daysBetween(from, to);
  if (days > 731) throw new PeriodError('El periodo personalizado puede tener como máximo dos años.');
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  return {
    kind: 'custom', from, to, days, label: rangeLabel(from, to), partial: today <= to, elapsedDays: elapsed(from, to, today),
    previous: previousOf(from, to, prevFrom, prevTo, today, rangeLabel), lastYear: null,
  };
}
