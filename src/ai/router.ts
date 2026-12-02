/**
 * MACROFASE 04 (A.3) — Model routing. Decide, para cada tipo de tarea, si va a un modelo (y a cuál), si la hace el
 * código determinista o si no lleva ninguno. Reglas:
 *   · un cálculo financiero nunca va a un modelo (`finance-calc` → determinista);
 *   · una notificación tradicional nunca lleva modelo (`traditional-notification` → ninguno);
 *   · una recomendación personalizada de compra o venta está prohibida (`personal-recommendation`), hasta revisión
 *     jurídica y regulatoria (E.10);
 *   · se elige el modelo más barato que cumple escalón y capacidades; nunca se baja de escalón en silencio: si no hay
 *     ninguno capaz, la tarea falla con `no_model`.
 */
import { priceOn, tierRank, type ModelEntry } from './catalog.js';
import { costMicro } from './cost.js';
import type { Capability, Sensitivity, TaskKind, Tier } from './types.js';

export interface TaskProfile {
  mode: 'model' | 'deterministic' | 'none' | 'forbidden';
  minTier: Tier;
  needs: Capability[];
  /** Tokens típicos, para comparar el coste esperado entre modelos. */
  typicalInput: number;
  typicalOutput: number;
  /** Salida máxima por defecto de la tarea. */
  maxOutput: number;
}

export const TASK_PROFILES: Record<TaskKind, TaskProfile> = {
  classify: { mode: 'model', minTier: 'economy', needs: ['text', 'structured'], typicalInput: 400, typicalOutput: 60, maxOutput: 120 },
  'notification-enrich': { mode: 'model', minTier: 'economy', needs: ['text'], typicalInput: 600, typicalOutput: 120, maxOutput: 180 },
  summarize: { mode: 'model', minTier: 'economy', needs: ['text'], typicalInput: 2_500, typicalOutput: 250, maxOutput: 400 },
  'insight-explain': { mode: 'model', minTier: 'standard', needs: ['text'], typicalInput: 2_000, typicalOutput: 350, maxOutput: 600 },
  assistant: { mode: 'model', minTier: 'standard', needs: ['text', 'tools'], typicalInput: 3_500, typicalOutput: 450, maxOutput: 900 },
  analysis: { mode: 'model', minTier: 'advanced', needs: ['text', 'tools'], typicalInput: 6_000, typicalOutput: 900, maxOutput: 1_200 },
  'finance-calc': { mode: 'deterministic', minTier: 'economy', needs: [], typicalInput: 0, typicalOutput: 0, maxOutput: 0 },
  'traditional-notification': { mode: 'none', minTier: 'economy', needs: [], typicalInput: 0, typicalOutput: 0, maxOutput: 0 },
  'personal-recommendation': { mode: 'forbidden', minTier: 'advanced', needs: [], typicalInput: 0, typicalOutput: 0, maxOutput: 0 },
};

export interface RouteContext {
  models: ModelEntry[];
  /** Proveedores utilizables ahora (configurados, no deshabilitados y con el circuito cerrado). */
  usable: (model: ModelEntry) => boolean;
  day: string;
  sensitivity: Sensitivity;
  stream: boolean;
  /** Capacidades extra que pide la llamada concreta (p. ej. structured). */
  extraNeeds?: Capability[];
}

export type RouteDecision =
  | { kind: 'model'; model: ModelEntry; reason: string; expectedMicro: number }
  | { kind: 'deterministic' | 'none' | 'forbidden'; reason: string }
  | { kind: 'unavailable'; reason: string };

export function route(task: TaskKind, context: RouteContext): RouteDecision {
  const profile = TASK_PROFILES[task];
  if (profile.mode === 'deterministic') return { kind: 'deterministic', reason: 'Cálculo financiero: lo hace el código, no un modelo.' };
  if (profile.mode === 'none') return { kind: 'none', reason: 'Las notificaciones tradicionales no usan modelos.' };
  if (profile.mode === 'forbidden') return { kind: 'forbidden', reason: 'Recomendaciones personalizadas deshabilitadas hasta revisión regulatoria.' };
  const needs = new Set<Capability>([...profile.needs, ...(context.extraNeeds || [])]);
  // El streaming es una preferencia: un modelo sin streaming sirve (la respuesta llega de una vez).
  const candidates = context.models
    .filter((model) => model.status === 'enabled')
    .filter((model) => tierRank(model.tier) >= tierRank(profile.minTier))
    .filter((model) => [...needs].every((need) => model.capabilities.includes(need)))
    .filter((model) => context.sensitivity !== 'personal-financial' || model.noTraining)
    .filter((model) => context.usable(model))
    .map((model) => {
      const price = priceOn(model, context.day);
      const expectedMicro = price ? costMicro({ input: profile.typicalInput, output: profile.typicalOutput, cacheRead: 0, cacheWrite: 0 }, price) : Number.POSITIVE_INFINITY;
      return { model, expectedMicro, streams: model.capabilities.includes('streaming') };
    })
    // Sin precio vigente no se puede presupuestar: fuera (salvo que no haya otro, y entonces falla en el gateway).
    .sort((a, b) => a.expectedMicro - b.expectedMicro || Number(b.streams && context.stream) - Number(a.streams && context.stream) || a.model.latency - b.model.latency);
  const best = candidates.find((row) => Number.isFinite(row.expectedMicro)) ?? candidates[0];
  if (!best) return { kind: 'unavailable', reason: `Ningún modelo disponible cumple ${profile.minTier} y ${[...needs].join(', ')}.` };
  return { kind: 'model', model: best.model, expectedMicro: best.expectedMicro, reason: `${best.model.label}: el más económico con escalón ${best.model.tier} para «${task}».` };
}
