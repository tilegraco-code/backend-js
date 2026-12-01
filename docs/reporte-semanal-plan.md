# Reporte semanal por email

Todos los lunes a las 9:00 (hora Argentina), cada owner/admin de cada org recibe un
mail con lo que hicieron sus Buddies la semana anterior (lunes a domingo), con
desglose por Buddy y por canal.

**Decisiones de alcance:**
- Solo email. No hay vista en el dashboard.
- Determinista: todos los números salen de un conteo en Postgres. Sin LLM.
- Destinatarios: owner y admin. Los `member` no lo reciben.

## Piezas

| Pieza | Archivo |
|---|---|
| Migración (opt-out, tabla `weekly_reports`, función de métricas, índices) | `db/migrations/weekly_reports.sql` |
| Métricas | `public.weekly_report_metrics(client_id, from, to) → jsonb` |
| Orquestación (semana, candado, destinatarios, envío) | `src/services/weekly-report.service.ts` |
| Render del mail, cálculo de la semana (puro, testeado) | `src/services/weekly-report.email.ts` |
| Cron (lunes 12:00 UTC) | `src/jobs/weekly-report.job.ts` |
| Corrida manual / preview | `POST /api/admin/weekly-report/run` |
| Baja (pública, token firmado) | `GET/POST /api/weekly-report/unsubscribe?t=…` |

## Qué mide

| Métrica | Definición |
|---|---|
| Conversaciones | chats con ≥1 mensaje entrante en la semana |
| Contactos nuevos | chats creados en la semana que además recibieron un mensaje (MercadoLibre abre un chat por venta aunque nadie escriba) |
| Respuestas del Buddy | filas de `agentuse` fuera de `test` y `document_review` |
| Derivadas a humano | `agent_learnings` con `type='escalation'` creadas en la semana (1 por chat) |
| Casos abiertos / completados | `chat_cases.opened_at` / `completed_at` en la semana, por tipo. **Solo aparecen si algún Buddy de la org tiene casos habilitados** (`agent_case_settings.enabled`) o si igual hubo casos en la semana. Si no, el resumen muestra 4 indicadores y la tabla por Buddy va sin la columna Casos |
| Preguntas de ML | recibidas, respondidas por el Buddy / por el vendedor, sin responder |
| Comentarios | recibidos, respondidos y para revisar, por plataforma |
| Pendientes (foto al cierre) | chats en Humano cuyo último mensaje es entrante (14 días) y preguntas de ML sin responder |
| Canales caídos | inboxes `disconnected`/`error`/`inactive` que no estén suspendidos por nosotros |
| Usos del mes | mismo conteo que el cobro por uso, contra `inboxes no-WEB × 1750` |

Los chats `TEST` no cuentan para nada. Cada métrica se compara con la semana
anterior. Las variaciones de volumen se muestran en gris (que baje no es "malo"); las
derivadas se pintan en verde si bajan y en rojo si suben.

**Por canal no se cuentan las respuestas del Buddy.** `agentuse.channel` no es
confiable: `src/routes/webhooks/unipile.route.ts` registra todo lo que entra por Unipile
como `'whatsapp'`, incluido Instagram. Las respuestas se cuentan por Buddy (`agent_id`).

## Quién lo recibe

- Se recorren todos los clientes. Una org **sin actividad** en la semana no recibe
  mail. Una cuenta cortada (trial o impago) no recibe mensajes, así que queda afuera
  sola.
- No se filtra por `unipile_inboxes`, porque MercadoLibre no vive ahí. Tampoco por
  `trial_disconnected_at`, que no se limpia cuando el cliente después se suscribe.
- Destinatarios: `user.role in ('owner','admin')` y `weekly_report_opt_out = false`,
  con el email sacado de `auth.users` y deduplicado.

## No mandar dos veces

`weekly_reports` tiene `unique (client_id, week_start)`. Antes de mandar se inserta la
fila en `sending` y al terminar queda en `sent`, `skipped` (`no_activity` o
`no_recipients`) o `failed`.

- Una fila `failed` se reintenta en la próxima corrida.
- Una fila que quedó en `sending` por un crash **no** se reintenta sola: es preferible
  no mandar a mandar dos veces. Para reenviar se usa `force: true` desde la ruta admin.

## Baja

El link del pie lleva un HMAC del `user_id` (`UNSUBSCRIBE_SECRET`, o `INTERNAL_API_KEY`
si no está definido) y no vence. El GET muestra una confirmación y la baja la hace el
POST, porque los antivirus abren solos los links de los mails. El mail incluye
`List-Unsubscribe` + `List-Unsubscribe-Post`, así que el "Cancelar suscripción" nativo
de Gmail también funciona. Hace falta `PUBLIC_URL` (la URL pública del backend): sin
ella, el mail sale sin link de baja.

Para reactivar a alguien: `update "user" set weekly_report_opt_out = false where user_id = …`.

## Variables de entorno

| Variable | Default | |
|---|---|---|
| `WEEKLY_REPORT_ENABLED` | — | **Tiene que valer `true`** para que el cron mande |
| `WEEKLY_REPORT_CRON` | `0 12 * * 1` | lunes 12:00 UTC = 9:00 AR |
| `PUBLIC_URL` | — | base del link de baja |
| `UNSUBSCRIBE_SECRET` | `INTERNAL_API_KEY` | firma del link de baja |
| `USAGE_INCLUDED_PER_INBOX` | 1750 | el mismo valor que usa el cobro |

## Probar antes de prender

```bash
# Qué pasaría con todas las orgs (no manda ni escribe nada)
curl -X POST $API/api/admin/weekly-report/run -H "x-internal-token: $TOKEN" \
  -H 'content-type: application/json' -d '{"dry_run": true}'

# El HTML del mail de una org
curl ... -d '{"dry_run": true, "client_id": 70}' | jq -r .preview.html > preview.html

# Mandarlo de verdad a una sola org, para una semana puntual
curl ... -d '{"client_id": 62, "week_start": "2026-11-23"}'
```

## Pendientes / ideas

- Toggle en el dashboard (Configuración → Notificaciones) para que el usuario vuelva
  a activar el reporte sin tocar la base.
- Arreglar el canal que registra `unipile.route.ts` (`'whatsapp'` fijo). Recién con eso
  se pueden mostrar las respuestas por canal.
