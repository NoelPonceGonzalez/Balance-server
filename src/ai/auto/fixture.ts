/**
 * MACROFASE 05 — Movimientos sintéticos (inventados, sin datos de usuarios) para probar patrones, recurrencias,
 * anomalías, clasificación e informes. Deterministas: misma semilla, mismos movimientos.
 */
import type { CategoryNode, PfMove } from '../../domain/personal-finance.js';

export const FIXTURE_TODAY = '2026-12-02';

export const FIXTURE_CATEGORIES: CategoryNode[] = [
  { name: 'Alimentación', parent: null, kind: 'expense', archived: false },
  { name: 'Supermercado', parent: 'Alimentación', kind: 'expense', archived: false, essential: true },
  { name: 'Restaurantes', parent: 'Alimentación', kind: 'expense', archived: false },
  { name: 'Vivienda', parent: null, kind: 'expense', archived: false, essential: true },
  { name: 'Suscripciones', parent: null, kind: 'expense', archived: false },
  { name: 'Compras', parent: null, kind: 'expense', archived: false },
  { name: 'Salud', parent: null, kind: 'expense', archived: false },
  { name: 'Ocio', parent: null, kind: 'expense', archived: true },
  { name: 'Nómina', parent: null, kind: 'income', archived: false },
  { name: 'Transferencia', parent: null, kind: 'both', archived: false },
];

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
const at = (y: number, m: number, d: number) => {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad(m)}-${pad(Math.min(d, last))}`;
};

export interface FixtureMovesOptions {
  /** Gasto extra en restaurantes en noviembre de 2026 (para anomalías). */
  restaurantSpike?: boolean;
  /** Mes desde el que deja de cobrarse el gimnasio. */
  gymStops?: string;
}

/** 14 meses (octubre 2025 – 2 de diciembre 2026). */
export function fixtureMoves(options: FixtureMovesOptions = {}): PfMove[] {
  const random = rng(42);
  const out: PfMove[] = [];
  let id = 0;
  const add = (date: string, eur: number | null, cls: PfMove['cls'], category: string, description: string, extra: Partial<PfMove> = {}) => {
    if (date > FIXTURE_TODAY) return;
    id += 1;
    out.push({ id: `m${id}`, type: cls === 'income' ? 'income' : cls === 'internal' ? 'transfer' : 'expense', date, eur, category, accountId: 'acc1', cls, description, ...extra });
  };
  const months: [number, number][] = Array.from({ length: 15 }, (_, i) => [2025 + Math.floor((9 + i) / 12), ((9 + i) % 12) + 1]);
  for (const [y, m] of months) {
    const month = `${y}-${pad(m)}`;
    add(at(y, m, 28), 2400, 'income', 'Nómina', 'TRANSFERENCIA NOMINA EMPRESA EJEMPLO SA');
    add(at(y, m, 1), 750, 'expense', 'Vivienda', 'RECIBO ALQUILER PISO');
    const netflix = month >= '2026-11' ? 13.99 : 12.99;
    add(at(y, m, 5), netflix, 'expense', 'Suscripciones', `COMPRA TARJ *4521 NETFLIX.COM ${pad(m)}/${y}`);
    add(at(y, m, 10), 10.99, 'expense', 'Suscripciones', 'SPOTIFY AB STOCKHOLM');
    if (!options.gymStops || month < options.gymStops) add(at(y, m, 3), 39.9, 'expense', 'Salud', 'BASIC FIT ESPANA');
    add(at(y, m, 15), 500, 'internal', 'Transferencia', 'TRASPASO A CUENTA AHORRO');
    // Supermercado cada semana con importe variable.
    for (let d = 2; d <= 28; d += 7) add(at(y, m, d), Math.round((55 + random() * 35) * 100) / 100, 'expense', 'Supermercado', 'MERCADONA VALENCIA');
    // Restaurantes: 6 al mes; en noviembre de 2026, 14 si hay pico.
    const meals = options.restaurantSpike && month === '2026-11' ? 14 : 6;
    for (let k = 0; k < meals; k += 1) add(at(y, m, 1 + Math.floor(random() * 27)), Math.round((18 + random() * 22) * 100) / 100, 'expense', 'Restaurantes', `BAR ${['PEPE', 'LUNA', 'SOL', 'CENTRAL'][k % 4]}`);
  }
  // Anual: seguro del hogar.
  add('2025-11-15', 320, 'expense', 'Vivienda', 'SEGURO HOGAR MAPFRE');
  add('2026-11-14', 320, 'expense', 'Vivienda', 'SEGURO HOGAR MAPFRE');
  // Extraordinario.
  add('2026-09-12', 899, 'expense', 'Compras', 'MEDIAMARKT TV');
  // Dos cargos iguales casi seguidos.
  add('2026-11-20', 45.5, 'expense', 'Compras', 'AMAZON MARKETPLACE');
  add('2026-11-21', 45.5, 'expense', 'Compras', 'AMAZON MARKETPLACE');
  // Ingreso extraordinario y un movimiento sin cambio a euros.
  add('2026-06-20', 1200, 'income', 'Nómina', 'PAGA EXTRA VERANO');
  add('2026-12-01', null, 'expense', 'Compras', 'COMPRA EN USD SIN CAMBIO');
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
