# Zernio como canal (WhatsApp oficial con coexistencia)

Estado (2026-11-30): fases 1–4 de WhatsApp Oficial implementadas sin commitear; falta
aplicar la migración, cargar env vars, deployar, registrar el webhook y probar con un número real.

### Pendiente para salir

1. Migración `db/migrations/zernio_channel.sql`.
2. backend-js: `ZERNIO_WEBHOOK_SECRET` (nuevo), `PUBLIC_URL` y `DASHBOARD_URL` (ya usadas por
   otros canales). Opcional `ZERNIO_WEBHOOK_LOG_PAYLOADS=1` para la Fase 0.
3. Registrar el webhook (una vez, tras el deploy):
   `POST https://zernio.com/api/v1/webhooks/settings` con `url = {PUBLIC_URL}/api/webhooks/zernio`,
   el mismo `secret` y `events = [message.received, message.sent, message.failed,
   account.connected, account.disconnected]`.
4. Probar con un número real y ajustar los nombres de campo de la conversación en
   `zernio-webhook.service.ts` (`participantName`/`participantPicture` no están confirmados).

### Decisiones tomadas en la implementación

- Trial: solo WhatsApp LITE. WhatsApp Oficial requiere plan pago (cuesta por cuenta).
- Unipile deja de aceptar conexiones nuevas de WhatsApp y LinkedIn; IG/Messenger/Telegram/X
  siguen por Unipile hasta que estén en Zernio. La tarjeta de LinkedIn solo se ve si hay una
  cuenta conectada.
- Un profile de Zernio por número (Zernio admite un WhatsApp por profile), en `zernio_profiles`.
- Lo que el dueño manda desde la app se guarda como saliente pero NO pasa el chat a humano
  (igual que Unipile/Evolution hoy).
- Follow-ups automáticos excluidos para chats `zn:` hasta tener templates.
- Reconectar un WhatsApp Oficial caído = volver a hacer el alta (no hay botón "Reconectar").

## Decisión (2026-11-30)

- **Migramos de Unipile a Zernio** para los canales nuevos. LinkedIn se deja de ofrecer.
- Nombres de producto: **WhatsApp Oficial** = Zernio · **WhatsApp LITE** = EvolutionAPI
  (reemplaza a Unipile como alternativa por QR).
- **No se da de baja a nadie en Unipile**: los inboxes existentes siguen funcionando igual;
  Zernio se suma, no reemplaza código existente.

## Por qué

Meta habilitó la **coexistencia**: el mismo número puede estar en la app WhatsApp Business
(el dueño sigue usándola en el celular) y en la Cloud API oficial a la vez. Antes había que
elegir, y por eso usamos Unipile (no oficial). Zernio es un BSP/agregador que hace el
Embedded Signup de Meta por nosotros y expone una API + webhooks unificados.

## Lo que hay que saber de Zernio (docs.zernio.com, leído 2026-11-30)

- **Multi-tenant**: un `profile` por cliente (`POST /v1/profiles`, `externalId = client_id`,
  gratis). Conexión: `GET /v1/connect/whatsapp?profileId&redirect_url&onboarding=business_app`
  → `authUrl`. Vuelve a `redirect_url` con `accountId`. Opción `signup=hosted` (página de
  Zernio, idioma `es`).
- **Onboarding coexistencia**: el cliente pone su número, Meta muestra un QR, lo escanea desde
  la app Business (Dispositivos vinculados). Requisitos: app ≥ 2.24.17, sin PIN de 2 pasos,
  sin otro proveedor conectado. Sincroniza hasta 6 meses de historial 1:1 y contactos.
- **Limitaciones en coexistencia**: 20 msg/s, grupos no, llamadas por API no, mensajes
  temporales / ver una vez desactivados, listas de difusión solo lectura, foto de perfil
  bloqueada, **hay que abrir la app al menos cada 14 días** o se cae la conexión.
- **Webhooks**: `POST /v1/webhooks/settings` (url, secret, events, profileIds). Eventos
  `message.received`, `message.sent`, `message.delivered/read/failed`, `reaction.received`,
  `comment.received`, eventos de cuenta. Firma `X-Zernio-Signature` = HMAC-SHA256 hex del
  body crudo. Entrega at-least-once → dedupe por `X-Zernio-Event-Id`. Trae
  `profiles[].externalId`.
- **Enviar**: `POST /v1/inbox/conversations/{conversationId}/messages`
  `{ accountId, message }`, `Authorization: Bearer`, `Idempotency-Key`. Fuera de la ventana
  de 24 h solo con `template` aprobado. Iniciar conversación: `POST /v1/inbox/conversations`.

## Costos

| Quién cobra | Qué | Monto |
|---|---|---|
| Zernio | Cuenta conectada (WhatsApp, IG, etc.) | 2 gratis; 3–10: USD 6/mes c/u; 11–100: USD 3; 101+: USD 1 |
| Zernio | Mensajes salientes del inbox | 10.000/mes gratis, luego USD 1 cada 10.000 (entrantes gratis) |
| Meta (a la tarjeta del WABA del cliente) | Respuestas dentro de 24 h (service) | 1.000 gratis por número/mes, después pago (a confirmar en el rate card de Meta) |
| Meta | Templates (marketing / utility / auth) | por mensaje entregado, según país |
| WhatsApp Business app | Lo que el dueño manda desde el celular | gratis |

Zernio dice no agregar markup sobre Meta.

## Superposición con Unipile

| Canal | Unipile | Zernio | Nota |
|---|---|---|---|
| WhatsApp | sí (no oficial, QR) | sí (oficial, coexistencia) | **choca** |
| Instagram DM | sí (login no oficial) | sí (Graph API oficial) | **choca** |
| Messenger | sí | sí | **choca** |
| Telegram | sí | sí | **choca** |
| X DM | sí | sí (USD 0,015 por DM, tarifa de X) | **choca** |
| Email (Gmail/Outlook/IMAP) | sí | sí | **choca** |
| LinkedIn | sí | no (DMs) | solo Unipile |
| SMS, LINE, WeChat, Slack, Discord, Reddit, Bluesky | no | sí | nuevos |
| Comentarios IG/FB/TikTok/YouTube, reseñas Google Business | no | sí | nuevos (otro producto) |

## Encaje en backend-js

El agente (agente-tilegra) es agnóstico al canal: backend-js recibe el webhook, llama a
`/invoke` y envía con `outgoingMessageService`. Ya hay tres `source` en `unipile_inboxes`
(`unipile`, `evolution`, `mercadolibre`): Zernio es un cuarto `source = 'zernio'` con el mismo
patrón que Evolution/MercadoLibre. **agente-tilegra no se toca.**

## Fases

### Fase 0 — Validación (sin código de producto)
1. Cuenta Zernio + API key. Un número de prueba en coexistencia.
2. Capturar payloads reales de `message.received`, `message.sent` (incluido el **eco de lo que
   el dueño manda desde la app**), adjuntos y eventos de cuenta. Guardarlos como fixtures.
3. Confirmar: nombre del campo de conversación, si llegan los ecos de la app, formato de
   adjuntos (URL o descarga por API), y el rate card de Meta para Argentina.

### Fase 1 — Backend: conexión
- Migración: en `unipile_inboxes` permitir `source = 'zernio'` + columnas `zernio_profile_id`,
  `zernio_account_id`; en `clients` (o tabla propia) el `zernio_profile_id` por cliente.
- `zernio-api.service.ts`: profiles, connect URL, list accounts, send, create conversation.
- `POST /api/zernio/connect` (auth): crea/reusa el profile del cliente y devuelve `authUrl`.
- `GET /api/zernio/callback`: valida state (`lib/oauth-state.ts`), crea el inbox `active`,
  redirige al dashboard.
- Disparar `inbox_connected` de Meta CAPI igual que los otros canales.

### Fase 2 — Backend: mensajes
- `POST /api/webhooks/zernio` con middleware HMAC sobre el body crudo + dedupe por event id.
- `zernio-webhook.service.ts`: resuelve inbox por `accountId`, upsert en `unipile_chats`
  (`chat_id = zn:{conversationId}`, `provider = 'WHATSAPP'`), inserta en `unipile_messages`,
  adjuntos vía `attachment-ingest`, debounce por canal, `dispatchToRuntime`.
- Eco desde la app (`message.sent` no originado por nosotros) → guardar como saliente y pasar
  el chat a `human`, igual que hoy con `is_sender` en Unipile.
- Rama `zernio` en `outgoingMessageService` con `Idempotency-Key`.
- Eventos de cuenta (desconexión, 14 días sin abrir la app) → `account_status` + aviso.
- Suspensión/desconexión: sumar `zernio` en `channel-disconnect` y `account-lifecycle`.

### Fase 3 — Ventana de 24 h
- Guardar `last_inbound_at` por chat. Fuera de ventana, `outgoingMessageService` devuelve un
  error claro (422 "Ventana de 24 h cerrada: hace falta un template").
- `unipile-follow-up.job` salta chats `zernio` fuera de ventana (templates en una fase
  posterior).

### Fase 4 — Dashboard
- En "Conectar canal" → WhatsApp: dos opciones, **"WhatsApp oficial (Meta)"** (Zernio,
  recomendado) y **"WhatsApp por QR"** (Unipile). Checklist de requisitos antes del botón.
- Estado del inbox y aviso de reconexión.
- Bandeja: deshabilitar el envío manual fuera de la ventana de 24 h.

### Fase 5 — Más adelante
- Templates (alta, aprobación, envío) para follow-ups y campañas.
- Instagram / Messenger oficiales vía Zernio y migración de clientes desde Unipile.
- Comentarios y reseñas de Google como entrada del agente.

## Templates de WhatsApp (2026-11-30)

- Viven en la WABA del cliente en Meta y se listan en vivo vía Zernio: no hay tabla propia.
  Lo único guardado es `unipile_inboxes.followup_template` ({name, language}).
- El template del seguimiento vive en el Buddy (`workflow.follow_up_template`), junto con
  `follow_up_enabled`: una sola fuente de la verdad. Opciones = aprobados con ≤1 variable en
  TODOS los WhatsApp Oficial del Buddy. (Antes estuvo en `unipile_inboxes.followup_template`;
  esa columna se borra después del deploy, ver la migración.)
- Backend (`zernio-templates.service.ts`, `zernio-templates.shape.ts`), rutas internas bajo
  `/api/zernio`: listar / crear / borrar templates por canal, elegir el del seguimiento del Buddy,
  listar aprobados de un chat y enviar un template en un chat (queda guardado con las
  variables completadas).
- Crear: header de texto opcional, cuerpo con variables posicionales `{{1}}…` y ejemplos
  (Meta los exige), footer opcional. Categorías UTILITY / MARKETING.
- Seguimiento: el cron incluye chats `zn:` solo de Buddies con `follow_up_template`; manda el
  template con `{{1}}` = primer nombre del contacto. Idempotency-Key por chat y día.
- Dashboard: `/dashboard/connect/whatsapp/[inboxId]` (engranaje en la tarjeta de WhatsApp) y,
  en la bandeja, el selector de templates reemplaza al cuadro de texto fuera de las 24 h.
- Formato de creación confirmado contra Meta (2026-11-30): `seguimiento_consulta` quedó
  PENDING con body + example.body_text.

## Instagram, Messenger y comentarios (2026-11-30)

Decisiones del usuario: comentarios → "las dos cosas" (privado redactado por el Buddy +
pública corta); dueño que responde desde la app → el chat pasa a Humano; Unipile deja de
aceptar Instagram/Messenger nuevos.

- Alta: `/api/auth/zernio/connect?platform=instagram|facebook|whatsapp` (dashboard) firma la
  plataforma en el state. Instagram por Instagram Login (no exige página de Facebook).
  `scopes=messaging,comments`. Un profile de Zernio por cuenta de cada plataforma.
- Reconectar: `?reconnect=<inboxId>` → `reconnectAccountId` de Zernio (mismo accountId e
  historial). No consume cupo. Botón "Reconectar" para canales de Zernio caídos o con error.
- DMs: mismo flujo que WhatsApp. Ventanas: Buddy 24 h; persona desde la bandeja hasta 7 días
  con `messageTag: HUMAN_AGENT` (`fromHuman` en sendOutgoing, lo pone /api/messages/send).
- Comentarios: OPCIONALES por canal (`unipile_inboxes.comments_enabled`, apagado por defecto;
  se prende en Canales → "Comentarios" → `/dashboard/connect/comentarios/[inboxId]`). Apagado,
  se guardan como `skipped` y no se responden.
- Comentarios (`zernio-comments.service.ts`, tabla `zernio_comments`): solo top-level y de
  otra persona. Thread del agente `zc:{commentId}` con `instructions`. Privado primero; la
  pública (4 frases rotadas con @usuario) solo si el privado salió. El `message.sent` de la
  respuesta privada trae el conversationId: se crea el chat `zn:{conv}` con el comentario y la
  respuesta (`dm_chat_id`). Cuando el contacto contesta, el Buddy recibe el comentario como
  contexto (7 días). Si el Buddy escala o no responde, el comentario queda en la bandeja como
  chat `zc:` en Humano y la respuesta de la persona sale como privada.
- Dueño desde la app: `message.sent` propio que no salió por la API → chat a Humano.
- `account.restricted` → account_status `error`; `account.recovered` → `connected`.
- Webhook de Zernio suscripto a: message.received/sent/failed, account.connected/disconnected/
  restricted/recovered, comment.received.
- Pendiente: TikTok (DMs solo respuesta, 10 mensajes en 48 h; comentarios), prueba real de IG/FB.

## Campañas por palabra clave en comentarios (2026-11-30)

- Tabla `zernio_comment_rules` (por canal): palabra clave, mensaje privado fijo, respuesta
  pública opcional (`{usuario}`), publicación opcional (link), archivo opcional.
- Al llegar un comentario, ANTES del Buddy: primera regla activa cuya palabra aparece como
  palabra completa (sin mayúsculas ni tildes) y, si tiene publicación, que sea esa
  (Instagram: compara el shortcode de /p/ /reel/ /reels/ /tv/). Coincide → privado fijo +
  pública de la campaña (o la rotativa). No coincide → Buddy si `comments_enabled`.
  Las campañas funcionan aunque el Buddy esté apagado. No cuentan como uso del Buddy.
- Archivo: la respuesta privada de Meta solo admite texto → link permanente
  `{DASHBOARD_URL}/f/{file_token}` que redirige a una URL firmada (10 min) del bucket privado
  `chat-attachments` (`comment-rules/{cliente}/…`). Se sube directo a Storage con URL firmada.
  Borrar la campaña borra el archivo y el link deja de andar.
- `zernio_comments.rule_id` registra qué campaña respondió (contador en la UI).

## TikTok (2026-11-30)

- Alta vía Zernio (`platform=tiktok`, app TikTok for Business). Requiere cuenta TikTok
  Business registrada fuera de la UE, Suiza y Reino Unido.
- DMs: solo respuesta; hasta 10 salientes en las 48 h siguientes al último mensaje del contacto
  (lo corta `outgoingMessageService` con un 422 claro).
- Comentarios (decisión del usuario: responder en público): TikTok no tiene respuesta privada
  a comentarios. El Buddy responde debajo del comentario (≤150 caracteres, `fitComment` recorta
  en la última palabra) y las campañas publican su mensaje como respuesta (sin archivo ni link).
  Mismo interruptor `comments_enabled`, apagado por defecto. El límite de 150 no está en las docs
  de Zernio: confirmar con la prueba real.
