import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { assertDatabaseAllowed, databaseNameOf } from './db-guard.js';
import { originAllowed, readSecurity, validateEnv } from './env-check.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, '..', '..', '.env') });
dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

function requiredSecret(name: string, devFallback: string): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (isProduction) {
    throw new Error(`Falta ${name}. Defínela en server/.env antes de arrancar en producción.`);
  }
  console.warn(`⚠️  ${name} no está definida: se usa un valor solo para desarrollo local.`);
  return devFallback;
}

const envReport = validateEnv(process.env);
for (const warning of envReport.warnings) console.warn(`⚠️  ${warning}`);
if (envReport.errors.length) {
  // Configuraciones inseguras combinadas a propósito (p. ej. administración sin HTTPS): no se arranca así.
  throw new Error(`Configuración no válida: ${envReport.errors.join(' ')}`);
}

/** MACROFASE 06: opciones de seguridad e infraestructura (ver config/env-check.ts). */
export const security = readSecurity(process.env);

const mongodbUri = process.env.MONGODB_URI?.trim() || 'mongodb://127.0.0.1:27017/patrimonio_dev';

export const config = {
  port: parseInt(process.env.PORT || '3010', 10),
  nodeEnv,
  jwtSecret: requiredSecret('JWT_SECRET', 'dev-only-patrimonio-secret'),
  mongodbUri,
  /** Base de datos autorizada para este entorno. La guarda se comprueba al cargar la configuración. */
  databaseName: assertDatabaseAllowed(nodeEnv, databaseNameOf(mongodbUri)),
};

export function getCorsAllowedOrigins(): string[] {
  const extra = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const local = [
    'http://localhost:3010',
    'http://127.0.0.1:3010',
    'http://localhost:5181',
    'http://127.0.0.1:5181',
  ];
  return [...new Set([...extra, ...(config.nodeEnv === 'production' ? [] : local)])];
}

export function isCorsOriginAllowed(origin: string | undefined): boolean {
  return originAllowed(origin, getCorsAllowedOrigins(), security.corsVercelPreviews);
}
