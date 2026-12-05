# Turnos como plugin: rubros y módulos

Estado al 2026-12-05. Sigue a [tipos-de-buddy-plan.md](tipos-de-buddy-plan.md) (fase 4: Buddy de Turnos).

## Por qué

El Buddy de Turnos nació para consultorios: pedía DNI siempre, hablaba de "pacientes", preguntaba la
cobertura, avisaba de privacidad y borraba los datos a los 90 días. Una barbería o un profesor de
inglés no necesita nada de eso. La agenda pasa a tener un **núcleo** que usa todo el mundo y
**módulos** que se prenden y apagan.

## Núcleo (siempre)

- **Rubro** (`template`): `health` (Salud), `beauty` (Belleza y estética), `services` (Servicios).
  Cambia el vocabulario (paciente/cliente, consultorio/local/negocio) y los módulos con que arranca.
  No limita qué módulos se pueden prender.
- Profesionales con su Google Calendar y su horario, prestaciones con su duración.
- **Datos de la persona**: nombre siempre, más los extra del negocio. El DNI depende de la
  identificación.
- **Identificación** (`identity`): `dni` (DNI + el mismo chat) o `chat` (solo el chat). En los dos
  casos, desde otro número hace falta el código del turno.
- Reglas de anticipación.

## Módulos (`modules`)

| Módulo | Qué hace | Salud | Otros rubros |
|---|---|---|---|
| `coverage` Coberturas | Obras sociales y prepagas; pregunta cobertura y número de afiliado | prendido | apagado |
| `documents` Documentos y borrado | Recibir archivos para el profesional (el modelo no los lee) **y** borrado automático de los datos y archivos pasado el plazo | prendido | apagado |
| `privacy` Aviso de privacidad | Aviso antes del primer dato | prendido | apagado |
| `records` Fichas | Fase 3. Hoy se muestra como "Próximamente" | — | — |

Los archivos de un chat se guardan sin que el modelo los lea (`sealed`) si el rubro es Salud o si
el módulo de documentos está prendido.

## Decisiones (aprobadas)

1. **Borrado:** el borrado automático aplica a los documentos y a los turnos viejos. La **ficha**
   se guarda hasta que el negocio la borra o el cliente lo pide (va a las preguntas para el abogado).
2. **Calendario:** muestra los turnos del Buddy y los otros eventos de Google como bloques
   "Ocupado", sin detalle.
3. **Privacidad:** se puede apagar; en el rubro Salud se muestra una advertencia. Lo mismo con el
   módulo de documentos y borrado.

## Compatibilidad

Una agenda guardada antes de esto (sin `modules`) se lee como Salud, con DNI y coberturas,
documentos y privacidad prendidos: no cambia nada hasta que el usuario la vuelve a guardar
(`withLegacyDefaults` en `src/schemas/appointment-config.ts`). Una agenda nueva arranca igual; el
selector de rubro del dashboard aplica los módulos recomendados. El runtime trata una agenda sin
`sealed` como sellada.

## Fases

### Fase 1: rubros, módulos e identificación (hecha)

- backend-js: esquema (`template`, `identity`, `modules`, `VOCABULARY`, `isSensitive`),
  `patientFields` según identificación y coberturas, `mine()` por chat, la retención solo corre con
  el módulo de documentos, `forRuntime` manda `vocabulary`, `identity`, `modules`, `sealed` y
  `privacy_notice: null` si el módulo está apagado.
- agente-tilegra: las tools hablan con el vocabulario del rubro, no piden DNI con identificación por
  chat, solo dan el aviso si existe, solo cuidan diagnósticos en Salud; `sealed_mode` respeta
  `sealed`. Copiloto: rubro en la agenda nueva, sumar una prepaga prende el módulo de coberturas,
  "¿qué falta?" respeta los módulos.
- dashboard: tab Agenda con selector de rubro, núcleo y tarjetas de módulos (Fichas como
  "Próximamente"); ejemplos de consultorio y barbería.

### Fase 2: página Calendario (hecha)

Hecho: `GET /api/appointments/calendar` (`src/services/appointments-calendar.service.ts`), cancelar sin
`chat_id`, y en el dashboard `/dashboard/calendar` (`lib/client/calendarPage.tsx`) con vista semana/día
en la zona de la agenda, filtro por profesional, "Ocupado" de Google y cancelar desde el detalle (el
Buddy no le avisa a la persona). El ítem del sidebar sale de `lib/db/hasAppointmentsAgent.ts`.

Plan original:


- Ítem "Calendario" en la barra lateral, visible solo si la cuenta tiene un Buddy de Turnos.
- Vista semanal (y diaria) de todos los profesionales de todos los Buddies de Turnos: los turnos del
  Buddy con su detalle (prestación, persona, código) y el resto de los eventos del calendario como
  "Ocupado".
- backend-js: `GET /api/appointments/calendar?from&to` que junta las filas de `appointments` y los
  ocupados de Google (vía Composio, como la búsqueda de horarios), verificando que el usuario sea de
  la cuenta.
- Acciones desde el calendario: cancelar un turno (mismo camino que la tool).

### Fase 3: Fichas (hecha)

Hecho:
- Tabla `client_records` (migración `dashboard-tilegra/supabase/migrations/20261205_client_records.sql`, aplicada) y `appointments.record_id`.
- backend-js: `client-records.service.ts` y `client-records-logic.ts`.
  - Una ficha por DNI, o por chat + nombre si la agenda no pide DNI, porque desde un mismo WhatsApp pueden reservar varias personas.
  - Al reservar con el módulo prendido se crea o actualiza la ficha, y lo que el modelo no mandó se completa desde la ficha del mismo chat. Una cobertura que ya no se acepta no se completa.
  - `POST /api/appointments/records` devuelve las fichas del chat.
- agente-tilegra: tool `datos_guardados`, presente solo con el módulo.
  - El Buddy confirma los datos en vez de volver a pedirlos y pregunta para quién es el turno si hay varias personas.
  - Nunca revela una ficha a otro chat, aunque tenga el DNI.
  - El copiloto prende y apaga el módulo.
- dashboard: página `/dashboard/fichas` (`lib/client/recordsPage.tsx`).
  - Buscador, datos, notas internas que el Buddy no ve y turnos.
  - Borrar la ficha borra también los datos de la persona en sus turnos. Avisa que el evento de Google y el chat no se tocan.
  - El ítem del sidebar aparece con el módulo prendido o si ya hay fichas.

Plan original:

- Tabla `client_records` por cuenta: identificador (DNI o chat), nombre, datos, notas del negocio,
  creada/actualizada. Los turnos apuntan a la ficha.
- Con el módulo prendido, al reservar se crea o actualiza la ficha; al volver, el Buddy la busca
  (por DNI o por chat) y **no vuelve a pedir los datos que ya tiene**, solo los confirma.
- Página "Fichas" (o pestaña dentro de Calendario) para ver, editar y borrar.
- La ficha no se borra con la retención de turnos: queda hasta que el negocio la borra o el cliente
  lo pide (el Buddy deriva el pedido a una persona).
- Sumar la pregunta al documento para el abogado ([turnos-datos-de-salud.md](turnos-datos-de-salud.md)).
