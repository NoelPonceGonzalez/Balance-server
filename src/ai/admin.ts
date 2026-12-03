/**
 * MACROFASE 05 (J) — Lógica pura de la administración de la inteligencia (sin base de datos): lectura de argumentos,
 * validación de cambios de plan e indicadores y métricas mínimas de uso. La usa src/scripts/ai-admin.ts, que es la
 * única vía de administración: no hay endpoints administrativos HTTP (un parámetro del cliente nunca prueba que
 * alguien sea administrador). Ver docs: la interfaz de administración queda para M06 (autenticación de administrador).
 */
import { CATALOG_DATA } from './catalog.js';
import { PLANS, type PlanKey } from './entitlements.js';
import { FEATURES, type Feature, type ProviderId } from './types.js';

export class AdminInputError extends Error {}

export interface AdminArgs {
  command: string;
  positional: string[];
  options: Record<string, string>;
  apply: boolean;
  production: boolean;
}

/** `ai-admin plan <id> --plan intelligence --aplicar` → { command: 'plan', positional: [id], options: { plan }, apply }. */
export function parseAdminArgs(argv: string[]): AdminArgs {
  const [command = 'ayuda', ...rest] = argv;
  const positional: string[] = [];
  const options: Record<string, string> = {};
  let apply = false;
  let production = false;
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i];
    if (item === '--aplicar') { apply = true; continue; }
    if (item === '--produccion') { production = true; continue; }
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new AdminInputError(`Falta el valor de --${key}.`);
      options[key] = value;
      i += 1;
      continue;
    }
    positional.push(item);
  }
  return { command, positional, options, apply, production };
}

const yes = (value: string, what: string) => {
  if (['si', 'sí', 'on', 'true'].includes(value.toLowerCase())) return true;
  if (['no', 'off', 'false'].includes(value.toLowerCase())) return false;
  throw new AdminInputError(`${what}: usa «si» o «no».`);
};

const LIMIT_KEYS = ['userDailyUsd', 'userMonthlyUsd', 'userDailyRuns', 'concurrentPerUser', 'perRequestUsd', 'maxOutputTokens', 'maxInputTokens'] as const;

/** Cambios de plan validados ($set de AiEntitlement). Nada de lo que no se nombra cambia. */
export function entitlementPatch(options: Record<string, string>): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  if (options.plan !== undefined) {
    if (!(PLANS as readonly string[]).includes(options.plan)) throw new AdminInputError(`Plan desconocido. Planes: ${PLANS.join(', ')}.`);
    set.plan = options.plan as PlanKey;
  }
  if (options.hasta !== undefined) {
    if (options.hasta === 'nunca') set.until = null;
    else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(options.hasta) || Number.isNaN(Date.parse(`${options.hasta}T23:59:59Z`))) throw new AdminInputError('Fecha no válida (AAAA-MM-DD o «nunca»).');
      set.until = new Date(`${options.hasta}T23:59:59Z`);
    }
  }
  if (options.estado !== undefined) {
    const map: Record<string, string> = { activo: 'active', active: 'active', suspendido: 'suspended', suspended: 'suspended' };
    if (!map[options.estado]) throw new AdminInputError('Estado: «activo» o «suspendido».');
    set.status = map[options.estado];
  }
  if (options.experimental !== undefined) set.experimental = yes(options.experimental, 'Experimental');
  if (options.modelos !== undefined) {
    const keys = options.modelos === 'todos' ? [] : options.modelos.split(',').map((item) => item.trim()).filter(Boolean);
    const known = new Set(CATALOG_DATA.map((model) => model.key));
    const unknown = keys.filter((key) => !known.has(key));
    if (unknown.length) throw new AdminInputError(`Modelos desconocidos: ${unknown.join(', ')}.`);
    set.allowedModels = keys;
  }
  if (options.apagar !== undefined) {
    const features = options.apagar === 'ninguna' ? [] : options.apagar.split(',').map((item) => item.trim()).filter(Boolean);
    const bad = features.filter((item) => !(FEATURES as readonly string[]).includes(item));
    if (bad.length) throw new AdminInputError(`Funciones desconocidas: ${bad.join(', ')}. Válidas: ${FEATURES.join(', ')}.`);
    set.disabledFeatures = features as Feature[];
  }
  if (options.limites !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(options.limites); } catch { throw new AdminInputError('Límites: JSON no válido.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AdminInputError('Límites: tiene que ser un objeto.');
    const limits: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(key)) throw new AdminInputError(`Límite desconocido: ${key}.`);
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new AdminInputError(`Límite ${key}: número ≥ 0.`);
      limits[key] = value;
    }
    set.limits = Object.keys(limits).length ? limits : null;
  }
  if (options.nota !== undefined) set.note = options.nota.slice(0, 200);
  if (!Object.keys(set).length) throw new AdminInputError('No hay nada que cambiar.');
  return set;
}

export interface FlagsState {
  off: boolean;
  providers: string[];
  features: string[];
}

const PROVIDERS: ProviderId[] = ['anthropic', 'openai', 'gemini'];

/** `--apagar-todo si`, `--proveedor anthropic=off`, `--funcion assistant=on` sobre el estado actual. */
export function flagsPatch(options: Record<string, string>, current: FlagsState): FlagsState {
  const next: FlagsState = { off: current.off, providers: [...current.providers], features: [...current.features] };
  let changed = false;
  if (options['apagar-todo'] !== undefined) { next.off = yes(options['apagar-todo'], 'Apagar todo'); changed = true; }
  const toggle = (list: string[], spec: string, valid: readonly string[], what: string) => {
    const [name, state] = spec.split('=');
    if (!valid.includes(name)) throw new AdminInputError(`${what} desconocido: ${name}. Válidos: ${valid.join(', ')}.`);
    const off = !yes(state ?? '', `${what} ${name}`);
    const set = new Set(list);
    if (off) set.add(name); else set.delete(name);
    return [...set].sort();
  };
  if (options.proveedor !== undefined) { next.providers = toggle(next.providers, options.proveedor, PROVIDERS, 'Proveedor'); changed = true; }
  if (options.funcion !== undefined) { next.features = toggle(next.features, options.funcion, FEATURES, 'Función'); changed = true; }
  if (!changed) throw new AdminInputError('No hay nada que cambiar.');
  return next;
}

export interface UsageRow {
  userId: string;
  feature: string;
  model: string;
  provider: string;
  status: string;
  error: string | null;
  estimatedMicro: number | null;
  reportedMicro: number | null;
  demo: boolean;
}

export interface UsageMetrics {
  runs: number;
  demoRuns: number;
  users: number;
  costUsd: number;
  byFeature: Record<string, { runs: number; usd: number }>;
  byModel: Record<string, { runs: number; usd: number }>;
  byStatus: Record<string, number>;
  errors: Record<string, number>;
  uncertainRuns: number;
}

/** Métricas mínimas: recuentos y costes agregados. Ni preguntas, ni respuestas, ni cifras financieras de nadie. */
export function usageMetrics(rows: UsageRow[]): UsageMetrics {
  const out: UsageMetrics = { runs: 0, demoRuns: 0, users: 0, costUsd: 0, byFeature: {}, byModel: {}, byStatus: {}, errors: {}, uncertainRuns: 0 };
  const users = new Set<string>();
  for (const row of rows) {
    if (row.demo) { out.demoRuns += 1; continue; }
    out.runs += 1;
    users.add(row.userId);
    const usd = (row.reportedMicro ?? row.estimatedMicro ?? 0) / 1_000_000;
    out.costUsd += usd;
    const feature = (out.byFeature[row.feature] ??= { runs: 0, usd: 0 });
    feature.runs += 1;
    feature.usd += usd;
    const model = (out.byModel[row.model] ??= { runs: 0, usd: 0 });
    model.runs += 1;
    model.usd += usd;
    out.byStatus[row.status] = (out.byStatus[row.status] ?? 0) + 1;
    if (row.error) out.errors[row.error] = (out.errors[row.error] ?? 0) + 1;
    if (row.status === 'uncertain') out.uncertainRuns += 1;
  }
  out.users = users.size;
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  out.costUsd = round(out.costUsd);
  for (const entry of [...Object.values(out.byFeature), ...Object.values(out.byModel)]) entry.usd = round(entry.usd);
  return out;
}

/** Conciliación: USD confirmado → micro-USD entero (sin negativos ni importes absurdos). */
export function reconcileAmount(usd: string): number {
  const value = Number(String(usd).replace(',', '.'));
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new AdminInputError('Importe confirmado no válido (USD entre 0 y 100).');
  return Math.round(value * 1_000_000);
}
