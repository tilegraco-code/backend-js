# Tipos de Buddy

Estado (2026-12-05): fases 1 a 5 hechas en la rama `tipos-de-buddy` de los 3 repos (sin pushear); migraciones `agent_kind`, `appointments` y `appointments_purge` aplicadas en prod. Pendiente: revisión legal (docs/turnos-datos-de-salud.md) y prueba real con el dentista.

## Problema

- El "tipo" ya existe (`agent.agent_type`: `react` | `router`), pero en la UI no se ve como tipo: un Buddy se vuelve router con un switch dentro de la tab **Derivación**.
- **Casos** es un agregado que se prende encima de cualquier Buddy, así que se siente pegado y no como parte del agente.
- "Derivar" significa dos cosas: pasarle la conversación a **otro Buddy** (router) y pasársela a **una persona** (`transferir_conversacion`). La gente lee "Derivación" y piensa en lo segundo.
- Las ramas de un router tienen que vivir cada una en su propio proyecto (el editor muestra un agente por proyecto), así que armar un equipo es saltar entre Buddies sin ver la relación.
- Queremos sumar **Turnos** (consultorios médicos) sin que sea otra tab incompatible.

## Modelo

Un Buddy tiene **un tipo**, que define qué hace, y una **base** igual para todos.

| Tipo (`kind`) | Qué hace | Tabs propias | `agent_type` (runtime) |
|---|---|---|---|
| `general` | Conversa y usa tools | Tareas | `react` |
| `cases` | Abre casos, pide datos y documentos, los lleva a Drive/Sheets | Casos + Tareas | `react` |
| `appointments` | Da, reprograma y cancela turnos y pide los datos del paciente | Agenda + Tareas | `react` |
| `coordinator` | No atiende: identifica el tema y pasa la conversación al Buddy que corresponde | Equipo | `router` |

**Base (todos los tipos):** Personalidad, Contexto, Canales, Seguimiento, Aprendizaje, Atención humana.

### Reglas

1. Un Buddy que atiende tiene **una sola especialidad estructurada** (casos *o* turnos). Para combinarlas se usa un Coordinador con un Buddy por especialidad.
2. **Las tools (Tareas) están en todos los tipos que atienden.** Casos + tools o Turnos + tools es válido; lo exclusivo es la especialidad, no las tools.
3. **El tipo se puede cambiar después de crear el Buddy.** Se muestra un aviso con la configuración que deja de aplicar, pero esa configuración **no se borra**: queda guardada y vuelve si se elige de nuevo ese tipo. El runtime solo carga lo que corresponde al tipo actual.
4. Un Coordinador no puede tener como rama a otro Coordinador (el runtime no soporta anidamiento, igual que hoy).

## Vocabulario

| Hoy | Nuevo |
|---|---|
| Tab "Derivación" + switch "es router" | Tipo **Coordinador**, tab **Equipo** |
| Rama / ruta | Buddy del equipo / área |
| Derivar a un humano / escalar | **Atención humana** ("pasar a una persona") |

"Derivar" se deja de usar en la UI.

## Datos

```sql
alter table public.agent
  add column kind text not null default 'general'
  check (kind in ('general','cases','appointments','coordinator'));

-- Backfill (prod al 2026-12-05: 28 react sin casos, 2 router, 0 con casos prendido)
update public.agent set kind = 'coordinator' where agent_type = 'router';
update public.agent a set kind = 'cases'
  from public.agent_case_settings s
  where s.agent_id = a.agent_id and s.enabled and a.agent_type <> 'router';
```

- `agent_type` queda como dato del runtime y **se deriva** de `kind` (`coordinator` → `router`, el resto → `react`). Para no tocar agente-tilegra en la fase 1, el endpoint que cambia el tipo escribe las dos columnas en la misma operación. Más adelante se puede reemplazar por una columna generada.
- `agent_case_settings.enabled` deja de ser el switch de la UI. Con `kind = 'cases'` las tools de casos se cargan; con otro tipo, no. Esto lo resuelve runtime-config en backend-js, que ya filtra qué config mandar según la topología.

## Manifiesto por tipo

Un único archivo compartido (ej. `lib/buddy-kinds.ts` en el dashboard, expuesto en `GET /api/catalog/buddy-kinds`) declara por tipo:

- `label`, `descripcion` (una línea, para el selector y para el copiloto)
- `tabs`: qué tabs propias muestra
- `requeridos`: qué tiene que estar configurado para que el Buddy funcione (ej. Turnos: al menos un profesional con agenda conectada)
- `validar(config)`: zod
- `preguntas`: qué tiene que preguntar el copiloto, en orden

La página del Buddy deja de tener `esCoordinador && ...` repartidos: toma las tabs del manifiesto. El copiloto lee el mismo manifiesto, así que la UI y el copiloto no se desincronizan.

## Motor de datos compartido

Hoy Casos trae su propio motor para pedir datos (campos, validación, condiciones, documentos requeridos). Se extrae como pieza reutilizable:

- **Casos** = motor de datos + documentos + Drive/Sheets
- **Turnos** = motor de datos + agenda

En la UI es el mismo editor ("Datos a pedir") dentro de las dos tabs. En el runtime, la misma lógica de "falta X, pedilo / lo que llegó no es lo pedido".

## Turnos (consultorios, Argentina)

Configuración de la tab **Agenda**:

- **Profesionales:** nombre, especialidad y agenda (Google Calendar o Cal.com, que ya están integrados)
- **Prestaciones:** consulta, control, etc., con su duración
- **Horarios de atención** y anticipación mínima y máxima
- **Coberturas:** obras sociales y prepagas aceptadas, y si atiende particular
- **Datos del paciente** (motor compartido): nombre, DNI, fecha de nacimiento, cobertura, número de afiliado, teléfono

- **Documentos para el médico** (switch): "El paciente puede mandar órdenes y estudios para el médico"

Tools del runtime: `buscar_turnos`, `reservar_turno`, `reprogramar_turno`, `cancelar_turno`, `mis_turnos`.

**Identificación del paciente:** DNI + el mismo chat en el que reservó. Desde otro chat hace falta el **código del turno** (`T-4821`) que el Buddy le da al reservar. No se usa número de historia clínica: un consultorio chico no lo tiene y el paciente no lo sabe.

**Implementación (4a):**
- Agenda: un JSON por Buddy en `agent_appointment_settings.config`, validado por `src/schemas/appointment-config.ts`. Nombre y DNI se piden siempre; cobertura y número de afiliado si hay obras sociales cargadas; los datos extra salen del motor compartido.
- Horarios: `src/services/appointment-slots.ts` (puro, con tests): horario de atención del profesional menos lo ocupado en su Google Calendar (incluye eventos de día completo), con anticipación mínima y máxima, en la zona horaria del consultorio. Los turnos arrancan al inicio de cada franja y se suceden cada la duración de la prestación.
- Reservas: `src/services/appointments.service.ts` + `POST /api/appointments/...`. Antes de reservar o reprogramar se vuelve a verificar que el horario esté libre. El evento lleva código y datos del paciente; la fila de `appointments` guarda chat, código, DNI y el id del evento.
- Runtime: `runtime-config` manda `appointments` solo si `kind = 'appointments'` y la agenda tiene al menos un profesional y una prestación activos; agente-tilegra arma las tools en `app/tools/appointments.py`.

### Qué se guarda

- **Datos del paciente** (nombre, DNI, fecha de nacimiento, cobertura, afiliado, teléfono): en una **tabla** con RLS por cliente, asociados al turno. El turno en sí vive en la agenda del consultorio (Calendar/Cal.com); Tilegra guarda la referencia al evento para reprogramar o cancelar.
- **Motivo de consulta:** no se pide ni se guarda por defecto. Si el consultorio lo quiere, lo activa a propósito como un dato más a pedir.
- **Documentos** (órdenes, recetas, estudios): en **Storage**, en un bucket **privado**, reusando `chat_documents` (dedup por sha256). Se asocian al turno para que el médico los vea en el dashboard junto a ese paciente y esa fecha. Se abren con URLs firmadas de vida corta y los ven solo los usuarios de ese cliente.

### Documentos: "guardar sin leer"

Hoy el runtime le muestra al modelo todo adjunto ([agente-tilegra/app/attachments.py](../../agente-tilegra/app/attachments.py)): imagen → visión, PDF → texto, y `describe_images` deja una descripción en el historial. Un Buddy de Turnos **no** hace eso:

- Al modelo le llega solo un aviso: *"el paciente adjuntó un archivo (receta.pdf)"*, suficiente para contestar "recibido, se lo paso al médico".
- No se llama a visión, ni a la extracción de texto, ni a `describe_images`. El contenido no queda en el historial.
- No pasa por la revisión de documentos de Casos (`app/documents.py`), que también usa el modelo y se cobra como uso.

Así, el contenido médico nunca pasa por el LLM: Tilegra lo guarda y el médico lo lee.

**Implementación (4b):**
- El switch es `accepts_documents` en la agenda. Viaja al runtime dentro de `appointments`.
- Runtime: `sealed_mode()` en `app/attachments.py`. En un Buddy de Turnos (y en un Coordinador con uno en su equipo, porque prepara el mensaje antes de saber a quién va) imágenes y documentos se reemplazan por una nota sin bajarlos, describirlos ni leerlos. Con el switch prendido la nota dice "lo va a ver el profesional"; apagado, "llevalo el día del turno". Los audios se siguen transcribiendo: son la conversación.
- Los archivos ya se guardaban para todos los chats en `chat_documents` (bucket privado `chat-attachments`); para Turnos no se revisan.
- Dashboard: tab **Turnos** (próximos y pasados) con los datos del paciente y los archivos del chat del turno. Cada archivo se abre con una URL firmada de 60 s, solo si el chat tiene un turno de ese Buddy.

### Datos sensibles (Ley 25.326)

- Es dato sensible todo lo referido a la salud (art. 2). En la práctica, **todo el turno** lo es: un turno con psiquiatría ya dice algo de la salud del paciente. Se tratan todos los datos del turno con ese cuidado, no solo los documentos.
- El consultorio puede tratarlos (art. 8, establecimientos y profesionales de la salud). Tilegra es **encargado del tratamiento** (art. 25): usa los datos solo para lo que pide el consultorio, no los cruza con otros clientes, no los usa para entrenar ni para Aprendizaje, y los borra o devuelve al terminar la relación.
- **Consentimiento:** un aviso corto cuando el agente pide los datos.
- **Logs:** no loguear los argumentos de las tools de turnos (DNI, cobertura) ni las URLs de los documentos.
- **Retención:** definir por cuánto tiempo se guardan los datos y los documentos después del turno (configurable por consultorio, con un default), y un cron que los borre.
- **Región:** el proyecto de Supabase está en us-east-2 (EE. UU.). Transferir datos a un país que Argentina no considera con protección adecuada requiere consentimiento expreso o cláusulas contractuales. **Revisar con un abogado** antes de venderlo, junto con el contrato de encargado del tratamiento.

**Implementación (4c):**
- Consentimiento: `privacy_notice` en la agenda (texto por defecto editable). La tool `reservar_turno` le indica al modelo darlo antes del primer dato.
- Retención: `retention_days` en la agenda (90 por defecto, 7 a 3650). Job diario 04:00 AR (`appointments-retention.job`, apagable con `APPOINTMENTS_RETENTION_ENABLED=false`) + `POST /api/admin/appointments-retention/run`. Vacía `patient_data` y `patient_dni`, marca `purged_at` y borra los archivos del chat recibidos antes del plazo (en Storage, solo si ninguna otra fila usa el mismo archivo). No toca el calendario del consultorio ni el historial del chat.
- Logs: `src/lib/safe-error.ts`; los errores de Turnos se registran sin el pedido (googleapis trae la descripción del evento) ni el detalle de Postgres.
- LangSmith apagado para los chats de Turnos (`tracing_context(enabled=False)` en `/invoke`).
- Para el abogado: `docs/turnos-datos-de-salud.md`.

Las tools sueltas de Calendar/Cal.com siguen disponibles en Tareas para un Buddy General que solo necesita ofrecer horarios. Turnos es el flujo completo con paciente y coberturas.

Plantilla nueva en `/dashboard/templates`: **Consultorio médico** (`kind = 'appointments'`, precargado).

## Copiloto

1. Primera pregunta: *"¿Qué querés que haga tu Buddy: responder consultas, gestionar casos, dar turnos o coordinar a otros Buddies?"* Las opciones salen del manifiesto.
2. Con el tipo definido, completa solo los `requeridos` de ese tipo (borrador mínimo armado por código, sin asumir; ver [[feedback_copiloto_menos_a_mas]]).
3. Si piden algo de otra especialidad ("y que también tome reclamos"), propone armar un Coordinador con dos Buddies en vez de mezclar.
4. Capacidades nuevas en el registro del copiloto: `cambiar_tipo_buddy`, `configurar_agenda`, `armar_equipo` (crear el Coordinador + sus Buddies).

## Fases

1. **Tipo + vocabulario.** Columna `kind` + backfill. Selector de tipo al crear (wizard) y en Personalidad para cambiarlo. Tabs según el manifiesto. Derivación → Equipo; Atención humana con su nombre. Sin cambios en el runtime.
2. **Equipo usable.** La tab Equipo muestra los Buddies como tarjetas con link y permite crear un Buddy nuevo desde ahí mismo (resuelve el salto entre proyectos).
3. **Motor de datos compartido.** Se extrae de Casos, sin cambiar su comportamiento.
4. **Turnos.**
   - 4a. Tab Agenda (profesionales, prestaciones, horarios, coberturas) + tools en agente-tilegra + tabla de datos del paciente + plantilla Consultorio médico.
   - 4b. Documentos para el médico: modo "guardar sin leer" en el runtime, bucket privado, asociación al turno y vista en el dashboard.
   - 4c. Cumplimiento: aviso de consentimiento, logs sin datos del paciente, retención con cron. Revisión legal (encargado del tratamiento + región) antes de venderlo.
5. **Copiloto.** Manifiesto en el registro de capacidades y las preguntas por tipo.

**Implementación (5):**
- El manifiesto viaja en `GET /api/capabilities` (`kinds`): el copiloto no tiene su propia lista. Lógica pura en `agente-tilegra/app/copilot/buddy_kinds.py`.
- Armado: negocio → **tipo** (chips, una sola opción) → objetivos → canales. Elegir el tipo ES pedir lo que hace: entra como primer objetivo y se confirma con los demás. Si escribe en vez de tocar un chip, se toma solo si se entiende un tipo. Si no elige en 2 preguntas, queda General y figura en "Elegido por mí".
- El objetivo del tipo no pasa por el plan de herramientas (un Buddy de Turnos no recibe ofertas de Google Calendar del catálogo) y un Coordinador no recibe herramientas. Se crea con `kind`; el cierre dice qué falta (agenda, tipos de caso, equipo) y no arranca la validación hasta que el tipo esté configurado.
- Charla: `change_kind` (tarjeta con lo que deja de aplicar), `configure_agenda` (profesionales con horarios, prestaciones con duración, coberturas, reglas; sin horarios o sin duración no se inventan: se pregunta) y `build_team` (busca los Buddies por nombre, mínimo 2). Agenda o equipo en un Buddy de otro tipo → propone cambiar el tipo primero. Agenda y equipo se releen al aplicar para no pisar cambios hechos en la pantalla.
- Mezclar especialidades (un Buddy de Turnos que también tome reclamos) → el copiloto explica que conviene un Coordinador con un Buddy para cada cosa.
- `configure_cases`: crea, cambia o desactiva tipos de caso (cuándo se abre, datos con su tipo, documentos), prefijo del número, links de Drive y Sheets. Un tipo nuevo sin "cuándo" o sin nada para pedir no se propone: se pregunta. `settings.enabled` se calcula como la pestaña (hay un tipo activo).
- `build_team` también CREA los Buddies que no existen (tipo que dijo o General; nombre, "Me ocupo de <área>", y el contexto y estilo del Coordinador). Un nombre ambiguo se pregunta, nunca se crea un duplicado. Se crean al aplicar, antes de guardar el equipo.
- Falta: pasar al Buddy recién creado en la misma conversación (hoy: «quiero ajustar a <nombre>»).
