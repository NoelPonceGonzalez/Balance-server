/**
 * MACROFASE 05 (J) — Administración local de la inteligencia. Única vía de administración (no hay endpoints HTTP de
 * administración: sin autenticación de administrador segura, quedan para M06). Se ejecuta en la máquina del
 * propietario con acceso a la base; por defecto NO escribe: enseña el antes y el después y pide --aplicar.
 *
 *   npx tsx src/scripts/ai-admin.ts uso [--dias 30] [--usuario <id>]     métricas agregadas (sin contenido)
 *   npx tsx src/scripts/ai-admin.ts inciertas                            reservas inciertas (pudieron cobrarse)
 *   npx tsx src/scripts/ai-admin.ts conciliar <reserva> <usd> --evidencia <ref. del proveedor> --actor <quién> [--aplicar]
 *   npx tsx src/scripts/ai-admin.ts rol <usuario> [--rol viewer|operator|ninguno] [--dias N] --actor <quién> [--aplicar]
 *   npx tsx src/scripts/ai-admin.ts plan <usuario>                       ver plan y capacidades
 *   npx tsx src/scripts/ai-admin.ts plan <usuario> [--plan p] [--hasta AAAA-MM-DD|nunca] [--estado activo|suspendido]
 *        [--experimental si|no] [--modelos a,b|todos] [--apagar f1,f2|ninguna] [--limites '{"userDailyUsd":0.05}']
 *        [--nota texto] --actor <quién> [--aplicar]
 *   npx tsx src/scripts/ai-admin.ts indicadores [--apagar-todo si|no] [--proveedor anthropic=off|on]
 *        [--funcion assistant=off|on] --actor <quién> [--aplicar]
 *   npx tsx src/scripts/ai-admin.ts registro [--n 30]                    últimas acciones administrativas
 *
 * Conexión por la guarda de src/config (fuera de producción solo patrimonio_dev o patrimonio_test). La base de
 * producción solo se toca si se pide con --produccion (decisión del propietario). Cada escritura deja traza en
 * pat_ai_admin_log (quién, qué, antes y después). Nada de esto hace llamadas a proveedores ni gasta dinero.
 */
import os from 'node:os';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { PRODUCTION_DATABASE } from '../config/db-guard.js';
import { AdminInputError, entitlementPatch, flagsPatch, parseAdminArgs, usageMetrics, type UsageRow } from '../ai/admin.js';
import { DEFAULT_LIMITS } from '../ai/config.js';
import { resolveEntitlement, type EntitlementRecord } from '../ai/entitlements.js';
import { MongoBudgetLedger } from '../ai/store-mongo.js';
import { AiEntitlement } from '../models/AiAccess.js';
import { AiAdminLog, AiFlags } from '../models/AiAdmin.js';
import { AiReservation } from '../models/AiBudget.js';
import { AiUsage } from '../models/AiUsage.js';
import { AdminGrant } from '../models/AdminGrant.js';
import { planReconcile } from '../ai/reconcile-service.js';

void config;
let args;
try {
  args = parseAdminArgs(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const { command, positional, options, apply, production } = args;
const changes = Object.keys(options).some((key) => key !== 'actor');
const writes = command === 'conciliar' || ((command === 'plan' || command === 'indicadores' || command === 'rol') && changes);

if (command === 'ayuda' || !['uso', 'inciertas', 'conciliar', 'plan', 'indicadores', 'registro'].includes(command)) {
  console.log('Uso: ai-admin uso | inciertas | conciliar <reserva> <usd> | plan <usuario> [...] | indicadores [...] | registro. Ver la cabecera del archivo.');
  process.exit(command === 'ayuda' ? 0 : 1);
}
if (writes && !options.actor) {
  console.error('Indica quién hace el cambio con --actor <nombre> (queda en el registro).');
  process.exit(1);
}

mongoose.set('autoIndex', false);
await connectDB();
await new Promise((resolve) => setTimeout(resolve, 1000));
if (!isDbConnected()) {
  console.error('No hay conexión con MongoDB.');
  process.exit(1);
}
if (mongoose.connection.name === PRODUCTION_DATABASE && !production) {
  console.error(`Esta es la base de producción (${PRODUCTION_DATABASE}). Solo se usa si lo pides con --produccion.`);
  await mongoose.disconnect();
  process.exit(1);
}

const log = (action: string, target: string | null, before: unknown, after: unknown) =>
  AiAdminLog.create({ actor: String(options.actor).slice(0, 80), action, target, before, after, host: os.hostname().slice(0, 60) });
const show = (label: string, value: unknown) => console.log(`${label}: ${JSON.stringify(value, null, 2)}`);
const done = async (code = 0) => { await mongoose.disconnect(); process.exit(code); };

try {
  if (command === 'uso') {
    const days = Math.min(400, Math.max(1, Number(options.dias || 30)));
    const filter: Record<string, unknown> = { at: { $gte: new Date(Date.now() - days * 86_400_000) } };
    if (options.usuario) {
      if (!mongoose.isValidObjectId(options.usuario)) throw new AdminInputError('Usuario no válido.');
      filter.userId = new mongoose.Types.ObjectId(options.usuario);
    }
    const rows = await AiUsage.find(filter).select('userId feature model provider status error estimatedMicro reportedMicro demo').lean();
    const metrics = usageMetrics(rows.map((row) => ({ ...row, userId: String(row.userId) }) as unknown as UsageRow));
    console.log(`Base: ${mongoose.connection.name} · últimos ${days} días${options.usuario ? ` · usuario ${options.usuario}` : ''}`);
    show('Métricas', metrics);
    const uncertain = await AiReservation.countDocuments({ status: 'uncertain' });
    console.log(`Reservas inciertas pendientes de conciliar: ${uncertain}`);
    await done();
  }

  if (command === 'inciertas') {
    const rows = await AiReservation.find({ status: 'uncertain' }).sort({ uncertainAt: -1 }).limit(200).lean();
    for (const row of rows) console.log(`${String(row._id)}  usuario …${String(row.userId).slice(-6)}  peor caso ${(row.micro / 1e6).toFixed(6)} USD  ${row.reason ?? ''}  ${row.uncertainAt?.toISOString?.() ?? ''}`);
    console.log(`${rows.length} reserva(s) incierta(s). Concilia cada una con el coste del panel del proveedor: conciliar <reserva> <usd>.`);
    await done();
  }

  if (command === 'conciliar') {
    const [id, usd] = positional;
    if (!id || usd === undefined) throw new AdminInputError('Uso: conciliar <reserva> <usd> --evidencia "<referencia del panel o factura>".');
    const reservation = mongoose.isValidObjectId(id) ? await AiReservation.findById(id).lean() : null;
    // MACROFASE 06 (M.2): sin evidencia del proveedor no se concilia (no se inventan costes).
    const plan = planReconcile(reservation ? { status: reservation.status, micro: reservation.micro } : null, { usd, evidence: options.evidencia, actor: options.actor });
    const micro = plan.actualMicro;
    if (plan.warning) console.log(`Aviso: ${plan.warning}`);
    show('Antes', { status: reservation!.status, peorCasoMicro: reservation!.micro });
    show('Después', { status: 'reconciled', confirmadoMicro: micro, diferenciaMicro: micro - reservation!.micro });
    if (!apply) { console.log('Simulación: no se ha cambiado nada. Repite con --aplicar.'); await done(); }
    const ok = await new MongoBudgetLedger().reconcile(id, micro);
    if (!ok) throw new AdminInputError('No se pudo conciliar (¿ya conciliada?).');
    await AiReservation.updateOne({ _id: id }, { $set: { evidence: plan.evidence, reconciledBy: plan.actor } });
    await log('reconcile', String(reservation!.userId), { micro: reservation!.micro }, { micro, evidence: plan.evidence });
    console.log('Conciliada.');
    await done();
  }

  if (command === 'plan') {
    const [userId] = positional;
    if (!userId || !mongoose.isValidObjectId(userId)) throw new AdminInputError('Uso: plan <usuario> [...].');
    const current = await AiEntitlement.findOne({ userId }).lean();
    const effective = (doc: unknown) => resolveEntitlement(doc ? (doc as EntitlementRecord) : null, DEFAULT_LIMITS, new Date());
    const view = (doc: unknown) => { const e = effective(doc); return { plan: e.plan, estado: e.status, caduca: e.until, caducado: e.expired, capacidades: e.capabilities, modelos: e.allowedModels ?? 'los habilitados', apagadas: e.disabledFeatures, origen: e.source }; };
    show('Actual', view(current));
    if (!writes) await done();
    const set = entitlementPatch(Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'actor')));
    const after = { ...(current || { plan: 'basic' }), ...set };
    show('Después', view(after));
    if (!apply) { console.log('Simulación: no se ha cambiado nada. Repite con --aplicar.'); await done(); }
    await AiEntitlement.updateOne({ userId }, { $set: set }, { upsert: true });
    await log('entitlement', userId, current ? { plan: current.plan, status: (current as { status?: string }).status, until: current.until } : null, set);
    console.log('Plan actualizado.');
    await done();
  }

  if (command === 'indicadores') {
    const doc = await AiFlags.findOne({ key: 'global' }).lean();
    const current = { off: doc?.off === true, providers: doc?.providers || [], features: doc?.features || [] };
    show('Actual', current);
    if (!writes) await done();
    const next = flagsPatch(Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'actor')), current);
    show('Después', next);
    if (!apply) { console.log('Simulación: no se ha cambiado nada. Repite con --aplicar. (El servidor lo aplica en 30 s.)'); await done(); }
    await AiFlags.updateOne({ key: 'global' }, { $set: { ...next, updatedBy: String(options.actor).slice(0, 80) } }, { upsert: true });
    await log('flags', null, current, next);
    console.log('Indicadores actualizados.');
    await done();
  }

  // MACROFASE 06 (L): roles de la administración interna (solo aquí; nunca por la API).
  //   rol <usuario>                          → ver
  //   rol <usuario> --rol viewer|operator|ninguno [--dias N] --actor <quién> [--aplicar]
  if (command === 'rol') {
    const [userId] = positional;
    if (!userId || !mongoose.isValidObjectId(userId)) throw new AdminInputError('Uso: rol <usuario> [--rol viewer|operator|ninguno].');
    const current = await AdminGrant.findOne({ userId }).lean();
    show('Actual', current ? { roles: current.roles, caduca: current.expiresAt, revocado: current.revokedAt } : 'sin rol');
    if (!writes) await done();
    const role = options.rol;
    if (!['viewer', 'operator', 'ninguno'].includes(role)) throw new AdminInputError('--rol debe ser viewer, operator o ninguno.');
    const days = options.dias ? Math.min(365, Math.max(1, Number(options.dias))) : null;
    const next = role === 'ninguno'
      ? { roles: [], revokedAt: new Date(), grantedBy: String(options.actor).slice(0, 80) }
      : { roles: [role], revokedAt: null, expiresAt: days ? new Date(Date.now() + days * 86_400_000) : null, grantedBy: String(options.actor).slice(0, 80) };
    show('Después', next);
    if (!apply) { console.log('Simulación: no se ha cambiado nada. Repite con --aplicar.'); await done(); }
    await AdminGrant.updateOne({ userId }, { $set: next }, { upsert: true });
    await log('admin-role', userId, current ? { roles: current.roles } : null, { roles: next.roles, expiresAt: (next as { expiresAt?: Date | null }).expiresAt ?? null });
    console.log('Rol actualizado.');
    await done();
  }

  if (command === 'registro') {
    const rows = await AiAdminLog.find({}).sort({ at: -1 }).limit(Math.min(200, Number(options.n || 30))).lean();
    for (const row of rows) console.log(`${row.at.toISOString()}  ${row.actor}  ${row.action}  ${row.target ?? ''}  ${JSON.stringify(row.after)}`);
    await done();
  }
} catch (error) {
  console.error(error instanceof AdminInputError ? error.message : `Error: ${(error as Error).message}`);
  await done(1);
}
