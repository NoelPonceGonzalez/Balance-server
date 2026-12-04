/**
 * MACROFASE 08 — Administración local de accesos comerciales (sin interfaz de administración). Se ejecuta en la máquina
 * del propietario; por defecto NO escribe: enseña el antes y el después y pide --aplicar. La base de producción solo
 * con NODE_ENV=production y --produccion. Cada escritura deja traza en pat_ai_admin_log. No cobra ni llama a nadie.
 *
 *   node --experimental-strip-types --import ../client/scripts/ts-register.mjs src/scripts/commerce-admin.ts ver <usuario>
 *   ... conceder <usuario> [--nivel free|plus|intelligence] [--tipo internal|beta|complimentary|promo] [--dias N|nunca]
 *       [--nota texto] --actor <quién> [--aplicar] [--produccion]
 *   ... revocar <usuario> <concesión> --actor <quién> [--aplicar] [--produccion]
 *
 * <usuario>: id, nombre de usuario o correo. Una concesión «internal» sin fecha es el acceso del creador: todo
 * incluido y sin cobro (el checkout la rechaza).
 */
import crypto from 'node:crypto';
import os from 'node:os';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { connectDB, isDbConnected } from '../config/database.js';
import { PRODUCTION_DATABASE } from '../config/db-guard.js';
import { parseAdminArgs } from '../ai/admin.js';
import { User } from '../models/User.js';
import { Subscription } from '../models/Commerce.js';
import { AiEntitlement } from '../models/AiAccess.js';
import { AiAdminLog } from '../models/AiAdmin.js';
import { EMPTY_SUBSCRIPTION, GRANT_KINDS, effectiveAccess, type Grant, type GrantKind } from '../commerce/subscription.js';
import { isTier, type Tier } from '../commerce/catalog.js';
import { toState } from '../billing/store-mongo.js';

void config;
const { command, positional, options, apply, production } = parseAdminArgs(process.argv.slice(2));
if (!['ver', 'conceder', 'revocar'].includes(command)) {
  console.log('Uso: commerce-admin ver <usuario> | conceder <usuario> [...] | revocar <usuario> <concesión>. Ver la cabecera.');
  process.exit(command === 'ayuda' ? 0 : 1);
}
const writes = command !== 'ver';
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
const done = async (code = 0) => { await mongoose.disconnect(); process.exit(code); };

const who = String(positional[0] || '').trim();
const user = !who ? null : mongoose.isValidObjectId(who)
  ? await User.findById(who).select('name username email').lean()
  : await User.findOne({ $or: [{ username: who.toLowerCase() }, { email: who.toLowerCase() }] }).select('name username email').lean();
if (!user) {
  console.error('No existe ese usuario.');
  await done(1);
}
const userId = String(user!._id);
const view = async () => {
  const doc = await Subscription.findOne({ userId }).lean();
  const grants = ((doc?.grants || []) as unknown as Grant[]);
  const ai = await AiEntitlement.findOne({ userId }).select('plan until status').lean();
  const access = effectiveAccess(toState(doc as Record<string, unknown> | null) ?? { ...EMPTY_SUBSCRIPTION }, grants, new Date());
  return { usuario: `${user!.username || '(sin usuario)'} · …${userId.slice(-6)}`, acceso: access, concesiones: grants, ajusteManualIA: ai ? { plan: ai.plan, until: ai.until, status: ai.status } : null };
};
console.log(`Base: ${mongoose.connection.name}`);
const before = await view();
console.log('Ahora:', JSON.stringify(before, null, 2));
if (command === 'ver') await done();

if (command === 'conceder') {
  const tier = (options.nivel || 'intelligence') as Tier;
  const kind = (options.tipo || 'internal') as GrantKind;
  if (!isTier(tier) || tier === 'free') { console.error('Nivel no válido (plus o intelligence).'); await done(1); }
  if (!(GRANT_KINDS as readonly string[]).includes(kind)) { console.error(`Tipo no válido (${GRANT_KINDS.join(', ')}).`); await done(1); }
  const days = !options.dias || options.dias === 'nunca' ? null : Math.max(1, Math.min(3650, Number(options.dias) || 0));
  const now = new Date();
  const existing = before.concesiones.find((g) => !g.revokedAt && g.kind === kind && g.tier === tier && g.until === null && days === null);
  if (existing) {
    console.log(`Ya tiene esa concesión sin fecha (${existing.id}). No hay nada que cambiar.`);
    await done();
  }
  const row: Grant = { id: crypto.randomBytes(6).toString('hex'), kind, tier, from: now.toISOString(), until: days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null, revokedAt: null, note: String(options.nota || '').slice(0, 160) };
  console.log('Se añadiría:', JSON.stringify(row));
  if (!apply) { console.log('Simulación: no se ha escrito nada. Repite con --aplicar.'); await done(); }
  await Subscription.updateOne({ userId }, { $push: { grants: row }, $setOnInsert: { ...EMPTY_SUBSCRIPTION } }, { upsert: true });
  await AiAdminLog.create({ actor: String(options.actor).slice(0, 80), action: 'commerce.grant', target: userId, before: before.concesiones, after: row, host: os.hostname().slice(0, 60) });
  console.log('Hecho:', JSON.stringify((await view()).acceso));
  await done();
}

if (command === 'revocar') {
  const grantId = String(positional[1] || '');
  const target = before.concesiones.find((g) => g.id === grantId && !g.revokedAt);
  if (!target) { console.error('No existe esa concesión activa.'); await done(1); }
  if (!apply) { console.log('Simulación: se revocaría', grantId, '. Repite con --aplicar.'); await done(); }
  await Subscription.updateOne({ userId, 'grants.id': grantId }, { $set: { 'grants.$.revokedAt': new Date().toISOString() } });
  await AiAdminLog.create({ actor: String(options.actor).slice(0, 80), action: 'commerce.revoke', target: userId, before: target, after: null, host: os.hostname().slice(0, 60) });
  console.log('Hecho:', JSON.stringify((await view()).acceso));
  await done();
}
