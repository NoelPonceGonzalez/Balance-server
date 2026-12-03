import nodemailer from 'nodemailer';
import { HttpError } from '../http.js';
import { externalEffectsEnabled } from '../config/effects.js';

function emailConfig() {
  const user = process.env.EMAIL_USER?.trim() || '';
  const pass = process.env.EMAIL_PASS?.trim() || '';
  const port = parseInt(process.env.EMAIL_PORT || '587', 10);
  return {
    host: process.env.EMAIL_HOST?.trim() || 'smtp.gmail.com',
    port,
    user,
    pass,
    from: process.env.EMAIL_FROM?.trim() || user,
    enabled: Boolean(user && pass),
  };
}

export function mailEnabled(): boolean {
  return externalEffectsEnabled() && emailConfig().enabled;
}

export async function sendPasswordCode(to: string, code: string): Promise<void> {
  if (!externalEffectsEnabled()) {
    throw new HttpError(503, 'En desarrollo y pruebas no se envían correos.');
  }
  const email = emailConfig();
  if (!email.enabled) {
    throw new HttpError(503, 'El envío de correo no está configurado en el servidor.');
  }
  const transporter = nodemailer.createTransport({
    host: email.host,
    port: email.port,
    secure: email.port === 465,
    auth: { user: email.user, pass: email.pass },
  });
  try {
    await transporter.sendMail({
      from: `"Balance" <${email.from}>`,
      to,
      subject: 'Código para cambiar la contraseña de Balance',
      text: `Tu código de Balance es ${code}.\n\nCaduca en 10 minutos. Si no has pedido cambiar la contraseña, ignora este mensaje.`,
      html: `<p style="font-family:sans-serif;color:#0f172a">Tu código de Balance es</p><p style="font-family:monospace;font-size:32px;font-weight:800;letter-spacing:6px;color:#0f172a">${code}</p><p style="font-family:sans-serif;color:#64748b;font-size:14px">Caduca en 10 minutos. Si no has pedido cambiar la contraseña, ignora este mensaje.</p>`,
    });
  } catch (error) {
    console.error('[EMAIL] No se ha podido enviar el código.');
    throw new HttpError(502, 'No se ha podido enviar el código. Inténtalo de nuevo.');
  }
}

/**
 * MACROFASE 08 (E.1): código de verificación del correo. Con MAIL_TRANSPORT=local (solo fuera de producción) no se
 * envía nada: el código se devuelve a quien lo pide para poder probar el flujo sin contratar un servicio de correo.
 * En producción solo funciona con el SMTP ya configurado; si no lo está, se informa y la app sigue sin bloquear.
 */
export type CodeDelivery = { delivered: 'email' | 'local'; devCode?: string };

export function mailTransport(): 'smtp' | 'local' | 'off' {
  const value = (process.env.MAIL_TRANSPORT || '').trim().toLowerCase();
  if (value === 'local' && process.env.NODE_ENV !== 'production') return 'local';
  return mailEnabled() ? 'smtp' : 'off';
}

export async function sendVerificationCode(to: string, code: string): Promise<CodeDelivery> {
  const transport = mailTransport();
  if (transport === 'local') return { delivered: 'local', devCode: code };
  if (transport === 'off') throw new HttpError(503, 'La verificación del correo todavía no está disponible.', 'mail_unavailable');
  const email = emailConfig();
  const transporter = nodemailer.createTransport({ host: email.host, port: email.port, secure: email.port === 465, auth: { user: email.user, pass: email.pass } });
  try {
    await transporter.sendMail({
      from: `"Balance" <${email.from}>`,
      to,
      subject: 'Código para confirmar tu correo en Balance',
      text: `Tu código para confirmar el correo es ${code}.\n\nCaduca en 15 minutos. Si no has creado una cuenta en Balance, ignora este mensaje.`,
    });
  } catch {
    console.error('[EMAIL] No se ha podido enviar el código de verificación.');
    throw new HttpError(502, 'No se ha podido enviar el código. Inténtalo de nuevo.');
  }
  return { delivered: 'email' };
}
