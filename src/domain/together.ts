/**
 * 5.G (Together) — Reglas puras de las finanzas compartidas, en céntimos enteros (sin tocar la política de
 * precisión D090/D091: los importes guardados siguen en euros; aquí solo se reparte de forma determinista).
 *  - Contextos: pareja, viaje, amigos, grupo, vivienda, evento, objetivo común.
 *  - Reparto: a partes iguales (todos o los elegidos), importes fijos o porcentajes. Política de céntimos:
 *    iguales → el resto va, de uno en uno, a los primeros según el orden del grupo; porcentajes → método del
 *    mayor resto (empates por el orden del grupo). Importes fijos deben sumar exactamente el total.
 *  - Liquidación parcial: el pago informado se separa del resto; nunca se cobra dos veces lo mismo.
 *  - Simplificación de deudas: solo propuesta informativa, que conserva el saldo neto de cada persona.
 */
import { amountFormat } from './money-text.js';

const TWO = amountFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const SHARED_CONTEXTS = ['couple', 'trip', 'friends', 'group', 'home', 'event', 'goal'] as const;
export type SharedContext = (typeof SHARED_CONTEXTS)[number];
export const CONTEXT_LABEL: Record<SharedContext, string> = {
  couple: 'Pareja', trip: 'Viaje', friends: 'Amigos', group: 'Grupo', home: 'Vivienda', event: 'Evento', goal: 'Objetivo común',
};

export const SPLIT_MODES = ['equal', 'amounts', 'percent'] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

export type SplitRule =
  | { mode: 'equal'; among?: string[] }
  | { mode: 'amounts'; values: Record<string, number> }
  | { mode: 'percent'; values: Record<string, number> };

export const toCents = (value: number) => (Number.isFinite(value) ? Math.round(value * 100) : 0);

export type ShareResult = { ok: true; shares: Map<string, number> } | { ok: false; error: string };

/** Parte de cada persona (en céntimos) de un gasto de `amountCents`. `order` es el orden del grupo. */
export function splitShares(amountCents: number, rule: SplitRule, order: string[]): ShareResult {
  if (!(amountCents > 0)) return { ok: false, error: 'El importe tiene que ser mayor que cero.' };
  const known = new Set(order);
  if (rule.mode === 'equal') {
    const chosen = (rule.among || []).filter((id) => known.has(id));
    const targets = chosen.length ? order.filter((id) => chosen.includes(id)) : order;
    if (!targets.length) return { ok: false, error: 'No hay nadie con quien repartir.' };
    const base = Math.trunc(amountCents / targets.length);
    let rest = amountCents - base * targets.length;
    const shares = new Map<string, number>();
    for (const id of targets) {
      shares.set(id, base + (rest > 0 ? 1 : 0));
      if (rest > 0) rest -= 1;
    }
    return { ok: true, shares };
  }
  const entries = Object.entries(rule.values).filter(([id]) => known.has(id));
  if (entries.length !== Object.keys(rule.values).length) return { ok: false, error: 'Hay alguien en el reparto que no está en el grupo.' };
  if (entries.some(([, value]) => !Number.isFinite(value) || value < 0)) return { ok: false, error: 'Las partes no pueden ser negativas.' };
  const ordered = order.filter((id) => entries.some(([entry]) => entry === id)).map((id) => [id, rule.values[id]] as const).filter(([, value]) => value > 0);
  if (!ordered.length) return { ok: false, error: 'Nadie tiene parte en este gasto.' };
  if (rule.mode === 'amounts') {
    const cents = ordered.map(([id, value]) => [id, toCents(value)] as const);
    const total = cents.reduce((sum, [, value]) => sum + value, 0);
    if (total !== amountCents) return { ok: false, error: `Las partes suman ${TWO.format(total / 100)} y el gasto es ${TWO.format(amountCents / 100)}.` };
    return { ok: true, shares: new Map(cents) };
  }
  const percent = ordered.reduce((sum, [, value]) => sum + value, 0);
  if (Math.abs(percent - 100) > 1e-6) return { ok: false, error: `Los porcentajes suman ${Math.round(percent * 100) / 100} % y tienen que sumar 100 %.` };
  const raw = ordered.map(([id, value], index) => ({ id, index, exact: (amountCents * value) / 100 }));
  const shares = new Map(raw.map((item) => [item.id, Math.floor(item.exact + 1e-9)]));
  let rest = amountCents - [...shares.values()].reduce((sum, value) => sum + value, 0);
  const byRemainder = [...raw].sort((a, b) => (b.exact - Math.floor(b.exact + 1e-9)) - (a.exact - Math.floor(a.exact + 1e-9)) || a.index - b.index);
  for (const item of byRemainder) {
    if (rest <= 0) break;
    shares.set(item.id, (shares.get(item.id) || 0) + 1);
    rest -= 1;
  }
  return { ok: true, shares };
}

/** Separa un pago parcial de una deuda: lo informado (a confirmar) y lo que sigue pendiente. */
export function partialPayment(totalCents: number, paidCents: number): { ok: true; reported: number; remaining: number } | { ok: false; error: string } {
  if (!(paidCents > 0)) return { ok: false, error: 'El pago tiene que ser mayor que cero.' };
  if (paidCents > totalCents) return { ok: false, error: 'No puedes pagar más de lo que debes en este pago.' };
  return { ok: true, reported: paidCents, remaining: totalCents - paidCents };
}

export interface Position { id: string; paid: number; share: number; net: number }

/** Lo que cada uno pagó (pagador) frente a lo que le toca (parte), en céntimos. */
export function positions(order: string[], expenses: { paidBy: string; shares: Map<string, number> }[], totals: { amount: number; paidBy: string }[]): Position[] {
  const paid = new Map(order.map((id) => [id, 0]));
  const share = new Map(order.map((id) => [id, 0]));
  for (const item of totals) if (paid.has(item.paidBy)) paid.set(item.paidBy, (paid.get(item.paidBy) || 0) + item.amount);
  for (const expense of expenses) for (const [id, value] of expense.shares) if (share.has(id)) share.set(id, (share.get(id) || 0) + value);
  return order.map((id) => ({ id, paid: paid.get(id) || 0, share: share.get(id) || 0, net: (paid.get(id) || 0) - (share.get(id) || 0) }));
}

export interface Transfer { fromId: string; toId: string; amount: number }

/** Propuesta con el menor número práctico de pagos (deudor mayor con acreedor mayor). Informativa. */
export function simplifyDebts(nets: { id: string; net: number }[]): Transfer[] {
  const debtors = nets.filter((item) => item.net < 0).map((item) => ({ id: item.id, left: -item.net })).sort((a, b) => b.left - a.left || a.id.localeCompare(b.id));
  const creditors = nets.filter((item) => item.net > 0).map((item) => ({ id: item.id, left: item.net })).sort((a, b) => b.left - a.left || a.id.localeCompare(b.id));
  const out: Transfer[] = [];
  let d = 0;
  let c = 0;
  while (d < debtors.length && c < creditors.length) {
    const pay = Math.min(debtors[d].left, creditors[c].left);
    if (pay > 0) out.push({ fromId: debtors[d].id, toId: creditors[c].id, amount: pay });
    debtors[d].left -= pay;
    creditors[c].left -= pay;
    if (debtors[d].left === 0) d += 1;
    if (creditors[c].left === 0) c += 1;
  }
  return out;
}

/** Comprueba que una propuesta deja a cada persona exactamente con su saldo neto (ni un céntimo más o menos). */
export function preservesNets(nets: { id: string; net: number }[], transfers: Transfer[]): boolean {
  const after = new Map(nets.map((item) => [item.id, item.net]));
  for (const row of transfers) {
    if (!(row.amount > 0) || !after.has(row.fromId) || !after.has(row.toId) || row.fromId === row.toId) return false;
    after.set(row.fromId, (after.get(row.fromId) || 0) + row.amount);
    after.set(row.toId, (after.get(row.toId) || 0) - row.amount);
  }
  return [...after.values()].every((value) => value === 0);
}

/** Presupuesto compartido por categoría: confirmado (gasto aceptado o sin cargo pendiente) frente a pendiente. */
export function sharedBudget(budgets: { category: string; amount: number }[], expenses: { category: string; amount: number; pending: boolean; counts: boolean }[]) {
  const categories = [...new Set([...budgets.map((item) => item.category), ...expenses.map((item) => item.category || 'Otro')])];
  return categories.map((category) => {
    const rows = expenses.filter((item) => item.counts && (item.category || 'Otro') === category);
    const confirmed = rows.filter((item) => !item.pending).reduce((sum, item) => sum + toCents(item.amount), 0);
    const pending = rows.filter((item) => item.pending).reduce((sum, item) => sum + toCents(item.amount), 0);
    const budget = budgets.find((item) => item.category === category);
    const limit = budget ? toCents(budget.amount) : null;
    return { category, budget: limit, confirmed, pending, left: limit == null ? null : limit - confirmed - pending, over: limit != null && confirmed + pending > limit };
  });
}
