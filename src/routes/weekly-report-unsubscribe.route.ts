// Baja del reporte semanal. Público: lo abre el destinatario desde el mail.
// La seguridad la da el token firmado (lib/unsubscribe-token.ts), no el internalTokenAuth.
//
// GET  → página de confirmación con un botón (no da de baja: los antivirus y los
//        clientes de correo abren los links de los mails solos).
// POST → da de baja. Lo usa el botón y también el "Cancelar suscripción" nativo de
//        Gmail/Outlook (header List-Unsubscribe-Post, RFC 8058).
import { FastifyInstance, FastifyReply } from 'fastify';
import { verifyUnsubscribeToken } from '../lib/unsubscribe-token';
import { APP_URL, BRAND_GREEN, escapeHtml } from '../services/email.service';
import { optOutWeeklyReport, WEEKLY_REPORT_KIND } from '../services/weekly-report.service';

function page(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex" />
  <title>${title}</title>
</head>
<body style="margin:0;background-color:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:480px;margin:64px auto;padding:40px;background:#ffffff;border:1px solid #ececec;border-radius:12px;">
    <h1 style="margin:0 0 16px;font-size:20px;color:#111111;">${title}</h1>
    ${bodyHtml}
  </div>
</body>
</html>`;
}

const P = (t: string) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#555555;">${t}</p>`;

function sendHtml(reply: FastifyReply, status: number, html: string) {
  return reply.status(status).type('text/html; charset=utf-8').send(html);
}

const invalid = () =>
  page('Link inválido', P('Este link no es válido. Si querés dejar de recibir el resumen semanal, escribinos y lo desactivamos.'));

export async function weeklyReportUnsubscribeRoute(app: FastifyInstance): Promise<void> {
  // El POST one-click llega como formulario. Fastify no lo parsea por defecto y el
  // cuerpo no nos importa (el token viaja en la query), así que se acepta tal cual.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => done(null, body),
  );

  app.get<{ Querystring: { t?: string } }>(
    '/unsubscribe',
    { schema: { hide: true } },
    async (request, reply) => {
      const token = request.query.t ?? '';
      const data = verifyUnsubscribeToken(token);
      if (!data || data.k !== WEEKLY_REPORT_KIND) return sendHtml(reply, 400, invalid());

      const action = `?t=${encodeURIComponent(token)}`;
      return sendHtml(
        reply,
        200,
        page(
          'Dejar de recibir el resumen semanal',
          P('Vas a dejar de recibir el resumen semanal de Tilegra en este email. El resto de los avisos (pagos, canales desconectados) siguen llegando.') +
            `<form method="post" action="${escapeHtml(action)}">
  <button type="submit" style="padding:12px 24px;background-color:${BRAND_GREEN};color:#ffffff;border:0;border-radius:8px;font-weight:600;font-size:15px;cursor:pointer;">Confirmar baja</button>
</form>`,
        ),
      );
    },
  );

  app.post<{ Querystring: { t?: string } }>(
    '/unsubscribe',
    { schema: { hide: true } },
    async (request, reply) => {
      const data = verifyUnsubscribeToken(request.query.t ?? '');
      if (!data || data.k !== WEEKLY_REPORT_KIND) return sendHtml(reply, 400, invalid());

      try {
        const found = await optOutWeeklyReport(data.uid);
        if (!found) request.log.warn({ user_id: data.uid }, 'weekly-report unsubscribe: usuario inexistente');
      } catch (err) {
        request.log.error({ err, user_id: data.uid }, 'weekly-report unsubscribe: error');
        return sendHtml(reply, 500, page('No pudimos darte de baja', P('Probá de nuevo en unos minutos.')));
      }
      request.log.info({ user_id: data.uid }, 'weekly-report: baja');
      return sendHtml(
        reply,
        200,
        page(
          'Listo',
          P('No vas a recibir más el resumen semanal.') +
            P(`<a href="${APP_URL}/dashboard" style="color:${BRAND_GREEN};">Ir a Tilegra</a>`),
        ),
      );
    },
  );
}
