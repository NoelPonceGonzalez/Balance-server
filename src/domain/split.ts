export interface SplitPerson {
  id: string;
  name: string;
  color: string;
  contributed: number;
}

export interface SplitExpense {
  paidBy: string;
  amount: number;
  /** Vacío: se reparte entre todas las personas que siguen en el plan. */
  splitAmong?: string[];
  /** 5.G: partes exactas por persona (importes o porcentajes ya resueltos). Sin ellas, reparto a partes iguales. */
  shares?: { id: string; amount: number }[];
}

/** 5.G: partes explícitas válidas (todas de personas del grupo y que suman el gasto exacto), en céntimos. */
function explicitShares(amount: number, shares: { id: string; amount: number }[] | undefined, known: Set<string>): Map<string, number> | null {
  if (!shares || shares.length === 0) return null;
  const out = new Map<string, number>();
  for (const share of shares) {
    if (!known.has(share.id)) return null;
    out.set(share.id, (out.get(share.id) || 0) + cents(share.amount));
  }
  const total = [...out.values()].reduce((sum, value) => sum + value, 0);
  return total === amount ? out : null;
}

export interface SplitResult {
  totalSpent: number;
  people: {
    id: string;
    name: string;
    color: string;
    contributed: number;
    spent: number;
    share: number;
    net: number;
  }[];
  transfers: { fromId: string; from: string; toId: string; to: string; amount: number }[];
}

function cents(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100);
}

function give(amount: number, targets: string[], rank: (id: string) => number): Map<string, number> {
  const owed = new Map<string, number>();
  if (targets.length === 0 || amount <= 0) return owed;
  const base = Math.trunc(amount / targets.length);
  let rest = amount - base * targets.length;
  for (const id of targets) owed.set(id, base);
  const order = [...targets].sort((a, b) => rank(b) - rank(a) || targets.indexOf(a) - targets.indexOf(b));
  for (const id of order) {
    if (rest <= 0) break;
    owed.set(id, (owed.get(id) || 0) + 1);
    rest -= 1;
  }
  return owed;
}

export function transfersOf(people: { id: string; name: string; net: number }[]): SplitResult['transfers'] {
  const debtors = people.filter((person) => cents(person.net) < 0).map((person) => ({ ...person, left: -cents(person.net) }));
  const creditors = people.filter((person) => cents(person.net) > 0).map((person) => ({ ...person, left: cents(person.net) }));
  debtors.sort((a, b) => b.left - a.left);
  creditors.sort((a, b) => b.left - a.left);
  const transfers: SplitResult['transfers'] = [];
  let debtor = 0;
  let creditor = 0;
  while (debtor < debtors.length && creditor < creditors.length) {
    const pay = Math.min(debtors[debtor].left, creditors[creditor].left);
    if (pay > 0) {
      transfers.push({
        fromId: debtors[debtor].id,
        from: debtors[debtor].name,
        toId: creditors[creditor].id,
        to: creditors[creditor].name,
        amount: pay / 100,
      });
    }
    debtors[debtor].left -= pay;
    creditors[creditor].left -= pay;
    if (debtors[debtor].left === 0) debtor += 1;
    if (creditors[creditor].left === 0) creditor += 1;
  }
  return transfers;
}

export interface BudgetPerson {
  id: string;
  pocket: number;
  used: number;
  left: number;
}

export interface BudgetBoard {
  budget: number;
  left: number;
  people: BudgetPerson[];
}

/** Lo que lleva cada uno al llegar, menos su parte de los gastos que cuentan. Lo de fuera no baja el presupuesto. */
export function budgetOf(
  members: { id: string; pocket: number }[],
  expenses: { amount: number; splitAmong?: string[]; counts?: boolean; shares?: { id: string; amount: number }[] }[],
): BudgetBoard {
  const ids = members.map((member) => member.id);
  const known = new Set(ids);
  const used = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const expense of expenses) {
    if (expense.counts === false) continue;
    const amount = cents(expense.amount);
    if (amount <= 0) continue;
    const exact = explicitShares(amount, expense.shares, known);
    if (exact) {
      for (const [id, share] of exact) used.set(id, (used.get(id) || 0) + share);
      continue;
    }
    const chosen = (expense.splitAmong || []).filter((id) => known.has(id));
    const targets = chosen.length > 0 ? chosen : ids;
    for (const [id, share] of give(amount, targets, () => 0)) used.set(id, (used.get(id) || 0) + share);
  }
  const people = members.map((member) => {
    const pocket = Math.max(0, cents(member.pocket));
    const spent = used.get(member.id) || 0;
    return { id: member.id, pocket: pocket / 100, used: spent / 100, left: (pocket - spent) / 100 };
  });
  const budget = people.reduce((sum, person) => sum + cents(person.pocket), 0);
  const left = people.reduce((sum, person) => sum + cents(person.left), 0);
  return { budget: budget / 100, left: left / 100, people };
}

/** Lo puesto más lo pagado. Cada gasto se reparte entre las personas elegidas, o entre todas. */
export function splitTrip(members: SplitPerson[], expenses: SplitExpense[]): SplitResult {
  const ids = members.map((member) => member.id);
  const known = new Set(ids);
  const contributed = new Map<string, number>();
  const spent = new Map<string, number>();
  for (const member of members) {
    contributed.set(member.id, Math.max(0, cents(member.contributed)));
    spent.set(member.id, 0);
  }
  let totalSpent = 0;
  const slices: { amount: number; targets: string[]; exact: Map<string, number> | null }[] = [];
  for (const expense of expenses) {
    const amount = cents(expense.amount);
    if (amount <= 0) continue;
    totalSpent += amount;
    if (known.has(expense.paidBy)) spent.set(expense.paidBy, (spent.get(expense.paidBy) || 0) + amount);
    const chosen = (expense.splitAmong || []).filter((id) => known.has(id));
    slices.push({ amount, targets: chosen.length > 0 ? chosen : ids, exact: explicitShares(amount, expense.shares, known) });
  }
  const credit = (id: string) => (contributed.get(id) || 0) + (spent.get(id) || 0);
  const owed = new Map<string, number>(ids.map((id) => [id, 0]));
  const add = (amount: number, targets: string[]) => {
    for (const [id, share] of give(amount, targets, credit)) owed.set(id, (owed.get(id) || 0) + share);
  };
  for (const slice of slices) {
    if (slice.exact) for (const [id, share] of slice.exact) owed.set(id, (owed.get(id) || 0) + share);
    else add(slice.amount, slice.targets);
  }
  add([...contributed.values()].reduce((sum, value) => sum + value, 0), ids);
  const people = members.map((member) => {
    const put = contributed.get(member.id) || 0;
    const paid = spent.get(member.id) || 0;
    const share = owed.get(member.id) || 0;
    return {
      id: member.id,
      name: member.name,
      color: member.color,
      contributed: put / 100,
      spent: paid / 100,
      share: share / 100,
      net: (put + paid - share) / 100,
    };
  });
  return { totalSpent: totalSpent / 100, people, transfers: transfersOf(people) };
}

/** Un pago ya confirmado reduce lo que queda por saldar, sin tocar lo que cada persona debía al principio. */
export function netsAfterConfirmed<T extends { id: string; net: number }>(people: T[], confirmed: { fromId: string; toId: string; amount: number }[]): T[] {
  const nets = new Map(people.map((person) => [person.id, cents(person.net)]));
  for (const row of confirmed) {
    const amount = cents(row.amount);
    if (amount <= 0) continue;
    if (nets.has(row.fromId)) nets.set(row.fromId, (nets.get(row.fromId) || 0) + amount);
    if (nets.has(row.toId)) nets.set(row.toId, (nets.get(row.toId) || 0) - amount);
  }
  return people.map((person) => ({ ...person, net: (nets.get(person.id) || 0) / 100 }));
}
