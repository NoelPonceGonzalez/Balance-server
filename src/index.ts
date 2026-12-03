import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { connectDB, isDbConnected } from './config/database.js';
import crypto from 'crypto';
import { config, isCorsOriginAllowed, security } from './config/env.js';
import { HttpError, ipKey, onRateLimited, rateLimit, useRateStore } from './http.js';
import type { AuthRequest } from './middleware/auth.js';
import { configureLog, logEvent, operationOf, pseudonym, requestIdOf } from './ops/log.js';
import { count, recordRequest } from './ops/metrics.js';
import { errorCode, onJobFailure } from './ops/jobs.js';
import { MongoRateStore } from './ops/rate-store-mongo.js';
import { useLeaseStore } from './ops/jobs.js';
import { MongoLeaseStore } from './ops/lease-mongo.js';
import { applyRetention, retentionPolicy } from './privacy/retention.js';
import adminRoutes from './security/admin-api.js';
import billingRoutes, { publicBilling } from './routes/billing.js';
import { webhookHandler, webhookLimit, webhookRaw } from './routes/billing-webhook.js';
import supportRoutes from './routes/support.js';
import productRoutes from './routes/product.js';
import { validateCommerce } from './commerce/gates.js';
import { commercialCheck } from './market/providers.js';
import { runJob } from './ops/jobs.js';
import authRoutes from './routes/auth.js';
import accountRoutes from './routes/accounts.js';
import holdingRoutes from './routes/holdings.js';
import movementRoutes from './routes/movements.js';
import dashboardRoutes from './routes/dashboard.js';
import planRoutes from './routes/plans.js';
import exportRoutes from './routes/export.js';
import marketRoutes from './routes/market.js';
import extraRoutes from './routes/extras.js';
import walletRoutes from './routes/wallets.js';
import limitRoutes from './routes/limits.js';
import reconciliationRoutes from './routes/reconciliation.js';
import wealthRoutes from './routes/wealth.js';
import investmentRoutes from './routes/investments.js';
import financeRoutes from './routes/finance.js';
import planningRoutes from './routes/planning.js';
import importRoutes from './routes/imports.js';
import aiRoutes from './routes/ai.js';
import aiInvestRoutes from './routes/ai-invest.js';
import aiAutoRoutes from './routes/ai-auto.js';
import aiReportsRoutes from './routes/ai-reports.js';
import { startSummaryLoop } from './ai/reports/scheduled.js';
import { invalidateOnWrite } from './ai/cache.js';
import { startMarketLoop } from './services/market.js';
import { startReminderLoop } from './services/plan-reminders.js';
import { startSmartLoop } from './ai/smart/runtime.js';
import { startAutomationLoop } from './ai/auto/runtime.js';
import { startSkinportFeed } from './services/skinport-feed.js';

const app = express();
// MACROFASE 06 (H): registro estructurado sin datos personales; el usuario va con seudónimo.
configureLog({ pseudonymKey: config.jwtSecret });
onRateLimited(() => count('rate_limited'));
onJobFailure((entry) => logEvent({ svc: 'jobs', op: entry.job, result: 'failed', code: entry.code }));

// MACROFASE 06 (C): saltos de proxy configurables (TRUST_PROXY_HOPS, 1 por defecto como hasta ahora).
app.set('trust proxy', security.trustProxyHops);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
  // MACROFASE 06 (C.2): la API solo devuelve datos; ningún contenido suyo debe ejecutarse ni enmarcarse.
  // La web servida con CLIENT_DIST no lleva esta política (la suya va en vercel.json).
  if (req.path.startsWith('/api') || req.path.startsWith('/health')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  }
  if (security.hsts && req.secure) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  next();
});

// MACROFASE 06 (H): identificador de petición (se devuelve en X-Request-Id), métricas por operación y,
// con ACCESS_LOG, una línea por petición: operación como patrón de ruta, estado, duración y seudónimo. Sin cuerpos.
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  const rid = requestIdOf(req.get('x-request-id'));
  res.locals.rid = rid;
  res.setHeader('X-Request-Id', rid);
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (!req.path.startsWith('/api') && !req.path.startsWith('/health')) return;
    const op = operationOf(req.method, req.baseUrl, req.route?.path);
    recordRequest(op, res.statusCode, ms);
    if (security.accessLog) {
      logEvent({ svc: 'api', op, rid, status: res.statusCode, ms: Math.round(ms), user: pseudonym((req as AuthRequest).userId) });
    }
  });
  next();
});

// MACROFASE 06 (E): límites compartidos entre instancias solo si se pide; la clave se guarda resumida.
if (security.rateLimitStore === 'mongo') {
  useRateStore(new MongoRateStore((key) => crypto.createHmac('sha256', config.jwtSecret).update(key).digest('hex')));
}

app.use(
  cors({
    origin(origin, callback) {
      if (isCorsOriginAllowed(origin)) callback(null, true);
      else callback(null, false);
    },
  }),
);
// MACROFASE 08 (F.4): el webhook de cobros lee el cuerpo exacto (la firma se calcula sobre él): antes del JSON.
app.post('/api/billing/webhook/:provider', webhookLimit, webhookRaw, webhookHandler);
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', db: isDbConnected() ? 'connected' : 'disconnected', app: 'patrimonio' });
});
// MACROFASE 06 (H.3): vivo (el proceso responde) y listo (puede atender: base conectada). Sin detalles internos.
app.get('/health/live', (_req, res) => {
  res.json({ status: 'ok' });
});
app.get('/health/ready', (_req, res) => {
  const ready = isDbConnected();
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'degraded' });
});

// MACROFASE 06 (E): red de seguridad por origen, muy por encima del uso normal (la app hace decenas por minuto).
app.use('/api', rateLimit(1200, 60_000, ipKey('api'), 'Demasiadas peticiones seguidas. Espera un momento.'));

app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (isDbConnected()) return next();
  return res.status(503).json({ error: 'La base de datos no está conectada. Inténtalo de nuevo en unos segundos.' });
});

// MACROFASE 05: tras una escritura correcta de un usuario, su caché de resultados deterministas deja de valer
// (va antes de todas las rutas para ver todas las escrituras; no cambia la respuesta).
app.use('/api', invalidateOnWrite);

app.use('/api/auth', authRoutes);
app.use('/api/accounts', accountRoutes);
app.use('/api/holdings', holdingRoutes);
app.use('/api/movements', movementRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/extras', extraRoutes);
app.use('/api/wallets', walletRoutes);
app.use('/api/limits', limitRoutes);
app.use('/api/reconciliation', reconciliationRoutes);
app.use('/api/wealth', wealthRoutes);
app.use('/api/investments', investmentRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/planning', planningRoutes);
app.use('/api/imports', importRoutes);
app.use('/api/ai/invest', aiInvestRoutes);
app.use('/api/ai/auto', aiAutoRoutes);
app.use('/api/ai/reports', aiReportsRoutes);
app.use('/api/ai', aiRoutes);
// MACROFASE 08: planes y suscripción, soporte, onboarding y preferencias de producto.
app.use('/api/billing', publicBilling);
app.use('/api/billing', billingRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/product', productRoutes);
// MACROFASE 06 (L): administración interna solo si se activa expresamente (ver security/admin-api.ts).
if (security.adminApi) app.use('/api/admin', adminRoutes);

const clientDist = process.env.CLIENT_DIST?.trim();
if (clientDist && fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api') || req.path === '/health') return next();
    res.sendFile(path.join(clientDist, 'index.html'), (error) => {
      if (error) next();
    });
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Cuerpo JSON mal formado o demasiado grande: error del cliente, no del servidor.
  const parse = err as { type?: string; status?: number };
  if (parse?.type === 'entity.parse.failed' || parse?.type === 'entity.too.large') {
    res.status(parse.status || 400).json({ error: parse.type === 'entity.too.large' ? 'Lo enviado es demasiado grande.' : 'Lo enviado no es válido.' });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  // MACROFASE 06 (H.1): sin el objeto completo (puede llevar valores del usuario): código, tipo y dónde ocurrió.
  const where = err instanceof Error ? (err.stack || '').split('\n').slice(1, 2).join('').trim().slice(0, 160) : '';
  logEvent({ svc: 'api', op: 'error', rid: res.locals.rid, code: errorCode(err), where });
  res.status(500).json({ error: 'Error interno del servidor.', rid: res.locals.rid });
});

// MACROFASE 06 (N): en modo comercial no se arranca con fuentes de datos sin licencia comercial confirmada.
// MACROFASE 08 (P): barreras de lanzamiento comercial. Con los valores por defecto (cobros apagados) no hay errores.
const commerceReport = validateCommerce(process.env);
for (const warning of commerceReport.warnings) console.warn(`⚠️  ${warning}`);
if (commerceReport.errors.length) throw new Error(`Comercial: ${commerceReport.errors.join(' ')}`);
const commercial = commercialCheck(process.env);
if (commercial.blocking.length) {
  throw new Error(`Modo comercial: faltan licencias de datos para ${commercial.blocking.map((b) => b.id).join(', ')} (B045).`);
}

const start = async () => {
  await connectDB();
  // MACROFASE 06 (G): con varias instancias, cada proceso periódico corre en una sola (lease en MongoDB).
  if (security.jobsCoordination) useLeaseStore(new MongoLeaseStore());
  startMarketLoop();
  startReminderLoop();
  // MACROFASE 04: avisos inteligentes (solo quien los activa), en su propio bucle: no retrasa los tradicionales.
  startSmartLoop();
  // MACROFASE 05: automatización (solo quien la activa), también en su propio bucle.
  startAutomationLoop();
  startSummaryLoop();
  startSkinportFeed();
  // MACROFASE 06 (J.5): retención configurable (sin variables no hace nada). Una vez al día, prioridad baja.
  const retention = retentionPolicy(process.env);
  if (retention.notificationsDays || retention.adminLogDays) {
    const sweep = () => void runJob('retencion', () => applyRetention(retention), { priority: 'low', intervalMs: 24 * 60 * 60_000 });
    setInterval(sweep, 24 * 60 * 60_000).unref?.();
    setTimeout(sweep, 10 * 60_000).unref?.();
  }
  // MACROFASE 06 (C): HOST configurable (0.0.0.0 por defecto, como hasta ahora; 127.0.0.1 detrás de un proxy HTTPS).
  const server = app.listen(config.port, security.host, () => {
    console.log(`✅ Patrimonio API en http://${security.host}:${config.port}`);
  });
  // MACROFASE 06 (E): una petición no puede tardar indefinidamente en llegar (cuerpos lentos).
  // No afecta a respuestas largas como el streaming de la IA.
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
};

void start();
