import { Account } from '../models/Account.js';
import { CsfloatKey } from '../models/CsfloatKey.js';
import { Alert } from '../models/Alert.js';
import { Extra } from '../models/Extra.js';
import { Holding } from '../models/Holding.js';
import { Movement } from '../models/Movement.js';
import { Notification } from '../models/Notification.js';
import { SavedOffer } from '../models/SavedOffer.js';
import { Snapshot } from '../models/Snapshot.js';
import { TrackedListing } from '../models/TrackedListing.js';
import { User } from '../models/User.js';
import { Wallet } from '../models/Wallet.js';
import { WealthItem } from '../models/WealthItem.js';
import { Budget } from '../models/Budget.js';
import { Category } from '../models/Category.js';
import { FixedMeta } from '../models/FixedMeta.js';
import { Import } from '../models/Import.js';
import { AiEntitlement, AiSettings } from '../models/AiAccess.js';
import { AiBudgetCounter, AiReservation } from '../models/AiBudget.js';
import { AiConversation } from '../models/AiConversation.js';
import { AiUsage } from '../models/AiUsage.js';
import { SmartEvent } from '../models/SmartEvent.js';
import { InsightRecord, InvestorProfile } from '../models/AiInvest.js';
import { AiSuggestion, AutomationState, ClassificationRule, ReportSnapshot } from '../models/AiAuto.js';
import { AiAdminLog } from '../models/AiAdmin.js';
import { invalidateUser } from '../ai/cache.js';
import { Follow } from '../models/Follow.js';
import { IdempotencyRecord } from '../models/IdempotencyRecord.js';
import { LimitOrder } from '../models/LimitOrder.js';
import { PushSub } from '../models/PushSub.js';
import { Receipt } from '../models/Receipt.js';
import { SkinWatch } from '../models/SkinWatch.js';
import { Watch } from '../models/Watch.js';
import { AuthSession } from '../models/AuthSession.js';
import { AdminGrant } from '../models/AdminGrant.js';
import { BillingCheckout, BillingEventRecord, BillingInvoice, ProductEvent, Subscription, SupportTicket } from '../models/Commerce.js';
import { resolveSharedPlansOnDelete } from './shared-departure.js';
import { stopBillingOnDelete } from './commerce.js';
import { analyticsKey } from './analytics.js';

export async function deleteUserData(userId: string): Promise<void> {
  const mine = { userId };
  // MACROFASE 08: primero se deja de cobrar (no habrá más renovaciones) y se resuelven los planes compartidos:
  // los personales se borran; los compartidos con más gente se conservan con esta persona anonimizada (B054).
  await stopBillingOnDelete(String(userId));
  await resolveSharedPlansOnDelete(String(userId));
  await Promise.all([
    Account.deleteMany(mine),
    Holding.deleteMany(mine),
    Movement.deleteMany(mine),
    Extra.deleteMany(mine),
    Wallet.deleteMany(mine),
    Snapshot.deleteMany(mine),
    Alert.deleteMany(mine),
    Notification.deleteMany(mine),
    SavedOffer.deleteMany(mine),
    TrackedListing.deleteMany(mine),
    CsfloatKey.deleteMany(mine),
    WealthItem.deleteMany(mine),
    Budget.deleteMany(mine),
    Category.deleteMany(mine),
    FixedMeta.deleteMany(mine),
    Import.deleteMany(mine),
    // MACROFASE 04: inteligencia (ajustes, plan, conversaciones, avisos, uso y contadores propios).
    AiSettings.deleteMany(mine),
    AiEntitlement.deleteMany(mine),
    AiConversation.deleteMany(mine),
    SmartEvent.deleteMany(mine),
    InvestorProfile.deleteMany(mine),
    InsightRecord.deleteMany(mine),
    AiSuggestion.deleteMany(mine),
    AutomationState.deleteMany(mine),
    ClassificationRule.deleteMany(mine),
    ReportSnapshot.deleteMany(mine),
    AiUsage.deleteMany(mine),
    AiReservation.deleteMany({ userId: String(userId) }),
    AiBudgetCounter.deleteMany({ key: { $regex: `^u:${String(userId).replace(/[^a-f0-9]/gi, '')}:` } }),
    // MACROFASE 06 (J.4): colecciones que el borrado no cubría. Las fotos de tiques, las suscripciones push del
    // dispositivo, las órdenes límite pendientes (que si no podrían seguir ejecutándose), los activos seguidos,
    // las vigilancias, las respuestas guardadas de escrituras recientes y las sesiones de dispositivo.
    Receipt.deleteMany(mine),
    PushSub.deleteMany(mine),
    LimitOrder.deleteMany(mine),
    Follow.deleteMany(mine),
    Watch.deleteMany(mine),
    SkinWatch.deleteMany(mine),
    IdempotencyRecord.deleteMany(mine),
    AuthSession.deleteMany(mine),
    AdminGrant.deleteMany(mine),
    // MACROFASE 08: suscripción, pagos iniciados, consultas y eventos de producto se borran; las facturas y el
    // registro técnico del proveedor se conservan sin vínculo con la persona (obligaciones de facturación).
    Subscription.deleteMany(mine),
    BillingCheckout.deleteMany(mine),
    SupportTicket.deleteMany(mine),
    ProductEvent.deleteMany({ userKey: analyticsKey(String(userId)) }),
    BillingInvoice.updateMany(mine, { $set: { userId: null, anonymizedAt: new Date() } }),
    BillingEventRecord.updateMany({ userId: String(userId) }, { $set: { userId: null } }),
    // MACROFASE 05 (J/M): el registro de administración se conserva (auditoría) pero sin identificar a la persona.
    AiAdminLog.updateMany({ target: String(userId) }, { $set: { target: '(cuenta eliminada)' } }),
  ]);
  await User.deleteOne({ _id: userId });
  invalidateUser(String(userId));
}
