/**
 * MACROFASE 08 (F.4) — Webhook de facturación. Se monta ANTES del lector JSON: la firma se comprueba sobre el cuerpo
 * exacto que se recibió. Sin sesión de usuario (lo llama el proveedor); la autenticidad la da la firma.
 * Respuestas: 200 aplicado/ignorado/duplicado (el proveedor no debe reintentar), 400 firma o cuerpo no válidos,
 * 404 si el modo de cobro está apagado o el proveedor no es el configurado, 500 si falla el guardado (reintentará).
 */
import express, { type Request, type Response } from 'express';
import { asyncRoute, HttpError, ipKey, rateLimit } from '../http.js';
import { handleWebhook } from '../services/commerce.js';

export const webhookRaw = express.raw({ type: '*/*', limit: '256kb' });
export const webhookLimit = rateLimit(600, 60_000, ipKey('billing-webhook'));

export const webhookHandler = asyncRoute(async (req: Request, res: Response) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (!raw) throw new HttpError(400, 'Cuerpo vacío.');
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) headers[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  const outcome = await handleWebhook(String(req.params.provider), raw, headers);
  res.json({ received: true, outcome: outcome.outcome });
});
