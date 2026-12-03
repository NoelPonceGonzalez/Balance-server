/**
 * MACROFASE 08 (M) — Aplica departurePlan a los planes de un usuario que borra su cuenta (B054). Ver la regla en
 * domain/shared-departure.ts. Se llama desde deleteUserData ANTES de borrar el resto.
 */
import { Plan } from '../models/Plan.js';
import { Notification } from '../models/Notification.js';
import { User } from '../models/User.js';
import { DEPARTED_NAME, departurePlan } from '../domain/shared-departure.js';

export async function resolveSharedPlansOnDelete(userId: string): Promise<{ deleted: number; kept: number }> {
  const plans = await Plan.find({ $or: [{ userId }, { 'members.userId': userId }] });
  let deleted = 0;
  let kept = 0;
  for (const plan of plans) {
    const decision = departurePlan({
      ownerId: String(plan.userId),
      kind: String(plan.kind || 'patrimonio'),
      members: plan.members.map((m) => ({ userId: String(m.userId), name: m.name, departed: Boolean(m.departedAt) })),
      expenses: plan.tripExpenses.map((e) => ({ id: String(e._id), paidBy: String(e.paidBy), hasReceipt: Boolean(e.receipt), charge: (e.charge || 'none') as 'none', hasChargeAccount: Boolean(e.chargeAccountId) })),
      activity: ((plan.get('tripActivity') || []) as { title: string }[]).map((a) => ({ title: String(a.title || '') })),
    }, userId);
    if (decision.action === 'delete') {
      await plan.deleteOne();
      deleted += 1;
      continue;
    }
    if (decision.memberIndex < 0) continue;
    const member = plan.members[decision.memberIndex];
    member.name = DEPARTED_NAME;
    member.departedAt = new Date();
    for (const expense of plan.tripExpenses) {
      if (!decision.expenseIds.includes(String(expense._id))) continue;
      expense.paidByName = DEPARTED_NAME;
      expense.receipt = '';
      expense.chargeAccountId = null;
      expense.chargeMovementId = '';
      // Un cargo pendiente iba contra una cuenta privada que ya no existe: deja de estar pendiente (importe intacto).
      if (expense.charge === 'pending') expense.charge = 'none';
    }
    const activity = (plan.get('tripActivity') || []) as { title: string; body?: string }[];
    for (const index of decision.activityIndexes) {
      if (activity[index]) activity[index].title = `${DEPARTED_NAME}${activity[index].title.slice(decision.previousName.length)}`;
    }
    activity.push({ at: new Date(), title: 'Un participante ha eliminado su cuenta', body: 'Sus gastos y su parte se conservan para que las cuentas cuadren.', kind: 'left', settlementId: null } as never);
    plan.set('tripActivity', activity);
    if (decision.newOwnerId) plan.set('userId', decision.newOwnerId);
    await plan.save();
    kept += 1;
    const others = plan.members.filter((m) => String(m.userId) !== userId && !m.departedAt).map((m) => m.userId);
    const alive = await User.find({ _id: { $in: others } }).select('_id').lean();
    if (alive.length) {
      await Notification.insertMany(alive.map((person) => ({
        userId: person._id, quoteKey: `reparto:${plan._id}`, title: 'Un participante ha eliminado su cuenta',
        body: `«${plan.name}» se conserva con todos sus gastos.`, direction: 'due', changePct: null,
      })));
    }
  }
  return { deleted, kept };
}
