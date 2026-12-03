/** MACROFASE 08 (E.2/E.5) — Progreso del onboarding. Puro. Preguntas opcionales; sin perfil de riesgo. */
export const ONBOARDING_GOALS = ['ahorros', 'inversiones', 'gastos', 'patrimonio', 'objetivos', 'compartidas'] as const;
export const FIRST_STEPS = ['cuenta', 'saldo', 'inversion', 'movimiento', 'plan', 'importar', 'demo'] as const;

export interface OnboardingState {
  goals: string[];
  step: 'goals' | 'first-step' | 'done';
  firstStep: string | null;
  startedAt: string | null;
  completedAt: string | null;
  skippedAt: string | null;
}

const isoOrNull = (value: unknown) => (value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null);

export function readOnboarding(raw: Record<string, unknown> | null): OnboardingState {
  const goals = Array.isArray(raw?.goals) ? (raw!.goals as unknown[]).filter((g): g is string => typeof g === 'string' && (ONBOARDING_GOALS as readonly string[]).includes(g)) : [];
  const step = raw?.step === 'first-step' || raw?.step === 'done' ? raw.step : 'goals';
  const first = typeof raw?.firstStep === 'string' && (FIRST_STEPS as readonly string[]).includes(raw.firstStep) ? raw.firstStep : null;
  return { goals, step, firstStep: first, startedAt: isoOrNull(raw?.startedAt), completedAt: isoOrNull(raw?.completedAt), skippedAt: isoOrNull(raw?.skippedAt) };
}
