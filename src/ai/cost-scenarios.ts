/**
 * MACROFASE 04 (G) — Coste y viabilidad. Modelo puro para estimar el gasto mensual en IA según usuarios y perfil de
 * uso, con los precios del catálogo (fechados y con fuente) y los límites configurados.
 *
 * Lo CONOCIDO: precios públicos del catálogo (fecha y URL en cada entrada), el modelo que elige el enrutador para
 * cada tarea, los límites por usuario y globales del gateway.
 * Lo HIPOTÉTICO (a validar con uso real, /api/ai/usage y pat_ai_usage): cuántas veces usa cada perfil cada función,
 * los tokens por llamada, la parte cacheada (0: no hay caché de prompts configurada) y el tipo de cambio USD/EUR.
 */
import { priceOn, type ModelEntry } from './catalog.js';
import { costMicro, MICRO } from './cost.js';
import type { AiLimits } from './config.js';
import { route } from './router.js';
import type { Feature, TaskKind } from './types.js';

export interface CallShape {
  task: TaskKind;
  feature: Feature;
  /** Tokens de entrada y salida por llamada (hipótesis). */
  input: number;
  output: number;
  sensitivity: 'personal-financial' | 'public';
  stream?: boolean;
  structured?: boolean;
}

/** Una pregunta al asistente = una ronda con herramientas + la respuesta (hipótesis; el máximo son 3 rondas). */
export const ACTIONS: Record<'question' | 'explain' | 'notice', CallShape[]> = {
  question: [
    { task: 'assistant', feature: 'assistant', input: 3_200, output: 80, sensitivity: 'personal-financial', stream: true },
    { task: 'assistant', feature: 'assistant', input: 4_800, output: 450, sensitivity: 'personal-financial', stream: true },
  ],
  explain: [{ task: 'insight-explain', feature: 'investment-insight', input: 900, output: 250, sensitivity: 'personal-financial', structured: true }],
  notice: [{ task: 'notification-enrich', feature: 'smart-notice', input: 450, output: 90, sensitivity: 'personal-financial', structured: true }],
};

export interface Profile {
  key: 'light' | 'habitual' | 'intensive' | 'abusive';
  label: string;
  /** Acciones al mes (hipótesis). */
  perMonth: { question: number; explain: number; notice: number };
}

export const PROFILES: Profile[] = [
  { key: 'light', label: 'Ligero', perMonth: { question: 8, explain: 1, notice: 0 } },
  { key: 'habitual', label: 'Habitual', perMonth: { question: 45, explain: 6, notice: 20 } },
  { key: 'intensive', label: 'Intensivo', perMonth: { question: 200, explain: 20, notice: 40 } },
  { key: 'abusive', label: 'Abusivo', perMonth: { question: 3_000, explain: 300, notice: 60 } },
];

export interface ActionCost {
  action: keyof typeof ACTIONS;
  micro: number;
  models: string[];
}

/** Coste de una acción con el modelo real que elegiría hoy el enrutador (todos los proveedores reales habilitados; nunca el de demostración). */
export function actionCosts(models: ModelEntry[], day: string): ActionCost[] {
  return (Object.keys(ACTIONS) as (keyof typeof ACTIONS)[]).map((action) => {
    let micro = 0;
    const used: string[] = [];
    for (const call of ACTIONS[action]) {
      const decision = route(call.task, { models, usable: (model) => model.provider !== 'mock', day, sensitivity: call.sensitivity, stream: Boolean(call.stream), extraNeeds: call.structured ? ['structured'] : [] });
      if (decision.kind !== 'model') throw new Error(`Sin modelo para ${call.task}`);
      const price = priceOn(decision.model, day);
      if (!price) throw new Error(`Sin precio para ${decision.model.key}`);
      micro += costMicro({ input: call.input, output: call.output, cacheRead: 0, cacheWrite: 0 }, price);
      used.push(decision.model.key);
    }
    return { action, micro, models: [...new Set(used)] };
  });
}

export interface ScenarioRow {
  users: number;
  profile: Profile['key'];
  /** Coste que generaría la demanda sin límites (USD/mes). */
  demandUsd: number;
  /** Coste con solo el límite por usuario (lo que haría falta de tope global para atender a todos con ese límite). */
  userCappedUsd: number;
  /** Coste tras aplicar el límite mensual por usuario y el global (USD/mes). */
  cappedUsd: number;
  perUserDemandUsd: number;
  perUserCappedUsd: number;
  /** Parte de la demanda atendida con los límites (0–1). */
  served: number;
  limitedBy: 'none' | 'user-month' | 'global-month';
}

export function costScenarios(models: ModelEntry[], day: string, limits: AiLimits, users = [100, 1_000, 10_000]): { actions: ActionCost[]; rows: ScenarioRow[] } {
  const actions = actionCosts(models, day);
  const of = (action: keyof typeof ACTIONS) => (actions.find((row) => row.action === action) as ActionCost).micro;
  const rows: ScenarioRow[] = [];
  for (const count of users) {
    for (const profile of PROFILES) {
      const perUser = (profile.perMonth.question * of('question') + profile.perMonth.explain * of('explain') + profile.perMonth.notice * of('notice')) / MICRO;
      const userCap = Math.min(limits.userMonthlyUsd, limits.userDailyUsd * 30);
      const perUserCapped = Math.min(perUser, userCap);
      const demand = perUser * count;
      const afterUser = perUserCapped * count;
      const capped = Math.min(afterUser, limits.globalMonthlyUsd);
      rows.push({
        users: count,
        profile: profile.key,
        demandUsd: round(demand),
        userCappedUsd: round(afterUser),
        cappedUsd: round(capped),
        perUserDemandUsd: round(perUser),
        perUserCappedUsd: round(capped / count),
        served: demand > 0 ? Math.round((capped / demand) * 1000) / 1000 : 1,
        limitedBy: afterUser > limits.globalMonthlyUsd ? 'global-month' : perUser > userCap ? 'user-month' : 'none',
      });
    }
  }
  return { actions, rows };
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;
