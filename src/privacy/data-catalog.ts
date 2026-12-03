/**
 * MACROFASE 06 (I.1 / J.1): catálogo de datos de Balance. Una fila por colección: qué guarda, para qué, si es
 * personal, cuánto se conserva, qué pasa al borrar la cuenta, si entra en la exportación personal y lo crítica que
 * es para una restauración. Las pruebas (data-catalog.test.ts) comprueban que cubre todas las colecciones de los
 * modelos y que coincide con el borrado de cuenta y la exportación. No es asesoramiento jurídico (B040).
 */
export type Category = 'identidad' | 'financiero' | 'compartido' | 'preferencias' | 'inteligencia' | 'avisos' | 'mercado' | 'operación';
export type OnDelete = 'borrar' | 'anonimizar' | 'caduca' | 'no-personal' | 'compartido';
export type Criticality = 'crítica' | 'importante' | 'reconstruible';

export type CatalogEntry = {
  collection: string;
  category: Category;
  contents: string;
  purpose: string;
  personal: 'sí' | 'no' | 'seudónimo';
  retention: string;
  onDelete: OnDelete;
  /** true = entra en la exportación personal; texto = motivo para no incluirla. */
  exported: true | string;
  backup: Criticality;
  /** Campos que nunca salen en la exportación (secretos o credenciales). */
  secretFields?: string[];
};

const KEEP = 'mientras exista la cuenta';

export const DATA_CATALOG: CatalogEntry[] = [
  { collection: 'pat_users', category: 'identidad', contents: 'nombre, usuario, correo, tema, zona horaria, hashes de contraseña y código, credenciales de huella', purpose: 'cuenta y acceso', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica', secretFields: ['passwordHash', 'lockHash', 'passkeys', 'passkeyChallenge', 'passkeyChallengeAt', 'resetCodeHash', 'resetCodeExpires', 'resetCodeTries', 'lockTries', 'lockUntil', 'sessionVersion'] },
  { collection: 'pat_auth_sessions', category: 'identidad', contents: 'sesiones por dispositivo: etiqueta gruesa, fechas y resumen del token', purpose: 'seguridad de la sesión', personal: 'sí', retention: 'caducidad + 14 días (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible', secretFields: ['currentHash', 'previous'] },
  { collection: 'pat_accounts', category: 'financiero', contents: 'cuentas, saldos, tipo, divisa', purpose: 'registro financiero', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_movements', category: 'financiero', contents: 'movimientos: fecha, importe, categoría, descripción, comercio', purpose: 'registro financiero (fuente de verdad)', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_holdings', category: 'financiero', contents: 'posiciones de inversión y coste', purpose: 'cartera', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_limit_orders', category: 'financiero', contents: 'órdenes límite y su estado', purpose: 'órdenes del usuario', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_wallets', category: 'financiero', contents: 'direcciones públicas de carteras vinculadas a cuentas', purpose: 'importar saldos de carteras', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_extras', category: 'financiero', contents: 'inversiones manuales adicionales', purpose: 'patrimonio', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_wealth_items', category: 'financiero', contents: 'bienes y deudas', purpose: 'patrimonio neto', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_snapshots', category: 'financiero', contents: 'foto diaria del patrimonio', purpose: 'históricos', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'crítica' },
  { collection: 'pat_budgets', category: 'financiero', contents: 'presupuestos', purpose: 'planificación', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_categories', category: 'preferencias', contents: 'categorías propias', purpose: 'clasificación', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_fixed_meta', category: 'financiero', contents: 'estado de pagos fijos', purpose: 'planificación', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_imports', category: 'financiero', contents: 'lotes importados (resumen y movimientos creados)', purpose: 'deshacer importaciones', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_receipts', category: 'financiero', contents: 'foto del tique (base64), líneas, fecha y comercio', purpose: 'justificantes', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_idempotency', category: 'operación', contents: 'respuesta guardada de escrituras recientes (puede incluir importes)', purpose: 'no duplicar operaciones', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: 'temporal y técnico: caduca solo', backup: 'reconstruible' },
  { collection: 'pat_plans', category: 'compartido', contents: 'planes, objetivos, viajes compartidos con participantes, gastos y liquidaciones', purpose: 'planificación y gastos compartidos', personal: 'sí', retention: KEEP, onDelete: 'compartido', exported: true, backup: 'crítica' },
  { collection: 'pat_alerts', category: 'avisos', contents: 'umbrales de aviso por activo', purpose: 'avisos de precio', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_follows', category: 'avisos', contents: 'activos seguidos', purpose: 'avisos de precio', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_notifications', category: 'avisos', contents: 'avisos enviados (texto, enlace, activo)', purpose: 'historial de avisos', personal: 'sí', retention: 'NOTIFICATIONS_RETENTION_DAYS (sin valor: mientras exista la cuenta)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_push_subs', category: 'avisos', contents: 'suscripción push del navegador (URL y claves)', purpose: 'enviar avisos al móvil', personal: 'sí', retention: 'hasta que se desactiva, falla o se cierran las sesiones', onDelete: 'borrar', exported: 'credenciales del dispositivo: no se exportan', backup: 'reconstruible', secretFields: ['p256dh', 'auth', 'endpoint'] },
  { collection: 'pat_watches', category: 'avisos', contents: 'vigilancias de skins (precio, float)', purpose: 'avisos de compra', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_skin_watches', category: 'avisos', contents: 'vigilancias de skins por nombre', purpose: 'avisos de compra', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_tracked_listings', category: 'avisos', contents: 'anuncios seguidos', purpose: 'avisos de compra', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_saved_offers', category: 'avisos', contents: 'ofertas guardadas', purpose: 'avisos de compra', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_csfloat_keys', category: 'preferencias', contents: 'clave de CSFloat del usuario (cifrada)', purpose: 'consultar anuncios', personal: 'sí', retention: 'hasta que se desconecta', onDelete: 'borrar', exported: 'credencial: no se exporta', backup: 'reconstruible' },
  { collection: 'pat_ai_settings', category: 'inteligencia', contents: 'preferencias y consentimientos de IA, automatización y resúmenes', purpose: 'configuración y consentimiento', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_ai_entitlements', category: 'inteligencia', contents: 'plan de inteligencia y límites', purpose: 'derechos de uso', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_ai_conversations', category: 'inteligencia', contents: 'conversaciones con el asistente', purpose: 'historial del asistente', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_ai_usage', category: 'inteligencia', contents: 'consumo por petición (modelo, tokens, coste; sin contenido)', purpose: 'control de costes', personal: 'sí', retention: '400 días (TTL)', onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_ai_reservations', category: 'inteligencia', contents: 'reservas de presupuesto por petición', purpose: 'control de costes', personal: 'seudónimo', retention: 'hasta conciliar', onDelete: 'borrar', exported: 'técnico: sin contenido del usuario', backup: 'importante' },
  { collection: 'pat_ai_budget_counters', category: 'inteligencia', contents: 'contadores de gasto por periodo', purpose: 'control de costes', personal: 'seudónimo', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: 'técnico: contadores', backup: 'reconstruible' },
  { collection: 'pat_ai_smart_events', category: 'inteligencia', contents: 'avisos inteligentes enviados', purpose: 'no repetir avisos', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_ai_investor_profiles', category: 'inteligencia', contents: 'perfil de inversor declarado', purpose: 'explicaciones de inversión', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_ai_insights', category: 'inteligencia', contents: 'análisis generados', purpose: 'caché de análisis', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_ai_suggestions', category: 'inteligencia', contents: 'sugerencias de automatización', purpose: 'automatización', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_ai_automation_state', category: 'inteligencia', contents: 'estado de la automatización', purpose: 'automatización', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: 'técnico: estado interno', backup: 'reconstruible' },
  { collection: 'pat_ai_classification_rules', category: 'preferencias', contents: 'reglas de categoría', purpose: 'clasificación', personal: 'sí', retention: KEEP, onDelete: 'borrar', exported: true, backup: 'importante' },
  { collection: 'pat_ai_reports', category: 'inteligencia', contents: 'informes guardados', purpose: 'informes', personal: 'sí', retention: 'caduca sola (TTL)', onDelete: 'borrar', exported: true, backup: 'reconstruible' },
  { collection: 'pat_ai_admin_log', category: 'operación', contents: 'acciones de administración', purpose: 'auditoría', personal: 'seudónimo', retention: 'auditoría (plazo a fijar con revisión jurídica)', onDelete: 'anonimizar', exported: 'registro de auditoría del servicio', backup: 'importante' },
  { collection: 'pat_ai_flags', category: 'operación', contents: 'interruptores globales de IA', purpose: 'operación', personal: 'no', retention: 'indefinida', onDelete: 'no-personal', exported: 'no personal', backup: 'importante' },
  { collection: 'pat_quotes', category: 'mercado', contents: 'cotizaciones', purpose: 'precios', personal: 'no', retention: 'se sobrescribe', onDelete: 'no-personal', exported: 'no personal', backup: 'reconstruible' },
  { collection: 'pat_rate_hits', category: 'operación', contents: 'contadores de límites (clave resumida)', purpose: 'protección contra abuso', personal: 'seudónimo', retention: 'minutos (TTL)', onDelete: 'caduca', exported: 'técnico y efímero', backup: 'reconstruible' },
  { collection: 'pat_job_leases', category: 'operación', contents: 'qué instancia ejecuta cada proceso', purpose: 'coordinación', personal: 'no', retention: 'se sobrescribe', onDelete: 'no-personal', exported: 'no personal', backup: 'reconstruible' },
  { collection: 'pat_admin_grants', category: 'operación', contents: 'roles de administración interna', purpose: 'autorización de administración', personal: 'sí', retention: 'mientras dure el rol', onDelete: 'borrar', exported: true, backup: 'importante' },
];

export function catalogOf(collection: string): CatalogEntry | undefined {
  return DATA_CATALOG.find((entry) => entry.collection === collection);
}
