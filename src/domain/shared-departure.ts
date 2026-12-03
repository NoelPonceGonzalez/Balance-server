/**
 * MACROFASE 08 (M) — B054: qué pasa con un plan compartido cuando alguien borra su cuenta. Puro.
 *
 * Antes: si el creador borraba su cuenta se borraba el plan entero, con los gastos e históricos de los demás.
 * Ahora:
 *   - Plan personal (no compartido) del usuario: se borra, como siempre.
 *   - Plan compartido en el que no queda nadie más: se borra.
 *   - Plan compartido con más participantes: SE CONSERVA. La persona pasa a «Cuenta eliminada» (sin su nombre),
 *     se le quitan las fotos de tiques que subió y las referencias a sus cuentas privadas, y la propiedad pasa al
 *     primer participante que queda (sucesor determinista). Importes, repartos, saldos y liquidaciones NO cambian:
 *     su línea sigue existiendo con lo que pagó y lo que le tocaba, para que las cuentas de los demás cuadren.
 * Pendiente de revisión jurídica (B040/B054): plazo de conservación de esa línea anonimizada.
 */
export const DEPARTED_NAME = 'Cuenta eliminada';

export interface DepartureInput {
  ownerId: string;
  kind: string;
  /** departed = ya borró su cuenta antes (no cuenta como participante que queda). */
  members: { userId: string; name: string; departed?: boolean }[];
  expenses: { id: string; paidBy: string; hasReceipt: boolean; charge: 'none' | 'pending' | 'done'; hasChargeAccount: boolean }[];
  activity: { title: string }[];
}

export type DepartureDecision =
  | { action: 'delete'; reason: string }
  | {
      action: 'keep';
      reason: string;
      newOwnerId: string | null;
      /** Índices de miembro a anonimizar (siempre el que se va). */
      memberIndex: number;
      previousName: string;
      /** Gastos que pagó: quitar foto y referencias a sus cuentas; el importe se queda. */
      expenseIds: string[];
      /** Entradas de actividad que empiezan por su nombre: se cambia el nombre por DEPARTED_NAME. */
      activityIndexes: number[];
    };

export function departurePlan(input: DepartureInput, userId: string): DepartureDecision {
  const isOwner = input.ownerId === userId;
  if (input.kind !== 'gastos') return isOwner ? { action: 'delete', reason: 'plan personal' } : { action: 'keep', reason: 'plan ajeno sin participación', newOwnerId: null, memberIndex: -1, previousName: '', expenseIds: [], activityIndexes: [] };
  const memberIndex = input.members.findIndex((m) => m.userId === userId);
  const others = input.members.filter((m) => m.userId !== userId && !m.departed);
  if (!others.length) return { action: 'delete', reason: 'no queda nadie más' };
  const previousName = memberIndex >= 0 ? input.members[memberIndex].name : '';
  const prefix = previousName ? `${previousName} ` : null;
  return {
    action: 'keep',
    reason: 'quedan otros participantes',
    newOwnerId: isOwner ? others[0].userId : null,
    memberIndex,
    previousName,
    expenseIds: input.expenses.filter((e) => e.paidBy === userId).map((e) => e.id),
    activityIndexes: prefix ? input.activity.map((a, i) => (a.title.startsWith(prefix) ? i : -1)).filter((i) => i >= 0) : [],
  };
}
