// Token del link "Dejar de recibir" de los mails periódicos (reporte semanal).
// Firma el user_id con HMAC: quien tiene el link puede dar de baja a ESE usuario y a
// nadie más. No vence a propósito: el link de un mail viejo tiene que seguir andando.
// Formato: base64url(payload) + "." + base64url(HMAC).
import { createHmac, timingSafeEqual } from 'node:crypto';

type Payload = { uid: string; k: string };

function secret(): string {
  const s = process.env.UNSUBSCRIBE_SECRET ?? process.env.INTERNAL_API_KEY;
  if (!s) throw new Error('UNSUBSCRIBE_SECRET / INTERNAL_API_KEY no configurada');
  return s;
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url');
}

/** `kind` = qué mail se da de baja (hoy solo 'weekly_report'). */
export function signUnsubscribeToken(userId: string, kind: string): string {
  const payload = Buffer.from(JSON.stringify({ uid: userId, k: kind } satisfies Payload)).toString(
    'base64url',
  );
  return `${payload}.${sign(payload)}`;
}

export function verifyUnsubscribeToken(token: string): Payload | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(payload));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Partial<Payload>;
    if (typeof data.uid !== 'string' || typeof data.k !== 'string') return null;
    return { uid: data.uid, k: data.k };
  } catch {
    return null;
  }
}
