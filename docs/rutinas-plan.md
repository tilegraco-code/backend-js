# Rutinas (flujos con pasos y Delegar a un humano)

Plan de implementación. Toca los 3 repos: `dashboard-tilegra` (panel Rutinas), `backend-js`
(datos, efectos de delegar) y `agente-tilegra` (el ejecutor).

**Estado (2026-12-14):** Fase 1 con código hecho en backend-js (typecheck limpio, 192 tests en
verde, 19 del validador); migración `db/migrations/routines.sql` aplicada en producción (2026-12-14). Fases 2 a 5
con código hecho en los 3 repos (la 5 sin probar en el navegador). Nada commiteado. Resto sin
empezar.

---

## Qué queremos

El cliente tiene que poder decir **"cuando pase esto, seguí estos pasos"** y que el Buddy los
siga siempre, en orden, sin saltearse ninguno. Ejemplo:

```
Cuando te pregunten por cotizaciones:
  Leé el stock → Buscá el producto → Corré el algoritmo de cotización → Respondé
```

Delegar a un humano deja de ser algo especial: es **un paso más** de una rutina, que lo que hace
es apagar la IA en ese chat. Las rutinas "que delegan" y las "que no delegan" se arman igual:
un árbol de pasos, una parte la decide el código y otra la IA.

## Cómo funciona hoy

- Las **Tareas** son un grafo (`agent_tasks` + `agent_task_edges`) que el dashboard edita en
  un canvas (`components/agents/tabs/tareas-tab.tsx`) y que al Buddy le llega **como texto en
  el system prompt** (`renderTasks` en `src/services/agent-system-message.service.ts`). El LLM
  las sigue a su criterio: puede saltear pasos, cambiarles el orden o abandonarlas, y nadie
  sabe en qué paso quedó un chat.
- La delegación es la tool `transferir_conversacion(motivo)` (`agente-tilegra/app/tools/escalate.py`),
  que el LLM llama **si le parece**. El runtime la detecta (`_detect_escalation` en
  `app/agent/graph.py`) y backend-js llama a `/api/escalate` del dashboard: chat a
  `state='human'`, learning en `agent_learnings` y mail al owner.

## Decisiones tomadas

| Tema | Decisión |
|---|---|
| Dónde vive | **Panel nuevo "Rutinas"** en la config de cada Buddy |
| Tareas | **Quedan tal como están**: no se toca ni el canvas, ni `agent_tasks`, ni cómo llegan al prompt |
| Diferencia para el cliente | Tareas = guía que el Buddy sigue a su criterio. Rutinas = pasos que el Buddy cumple siempre, en orden |
| Forma | Una **lista de rutinas** por Buddy; cada una tiene su disparador y su propio árbol, y se prende o apaga sola |
| Delegar | `transferir_conversacion` **se transforma en "Delegar a un humano"**: una sola acción, la usa el paso de una rutina y el Buddy cuando no puede resolver |
| Qué hace delegar | Apaga la IA en el chat (`state='human'`), avisa y deja el motivo. Nada más |
| Disparadores | Por **contexto** (no por palabras exactas): los evalúa un LLM con salida estructurada |
| Pasos | 5 tipos: Pedir dato, Usar tool, Condición, Responder, Delegar a un humano |
| Interrupciones | Si a mitad de una rutina el cliente pregunta otra cosa, el Buddy pregunta "¿cancelamos X o te respondo cuando terminemos?" |
| Datos de las tools | **El Buddy detecta qué datos tiene y cuáles faltan.** Arma los argumentos con lo que ya se habló; si falta alguno, se lo pide al cliente antes de correr la tool. El cliente no mapea nada a mano |
| Coordinador | **El Coordinador no tiene Rutinas propias**, pero **las rutinas de los Buddies que cuelgan de él sí corren** cuando el chat llega a esa rama |
| Dos rutinas a la vez | **Arranca una sola.** Que dos disparadores apliquen al mismo mensaje es un error de armado: se avisa al guardar |
| Costo | **Incluido.** La llamada del despachador no cuenta como un uso aparte |
| Plantillas | **No traen rutinas** (las plantillas van a desaparecer). **El copiloto sí tiene que poder armarlas** |

---

## Diseño

### Datos

Tablas nuevas, todas con `client_id` y RLS por cliente. No se toca ninguna tabla existente.

**`agent_routines`**: una fila por rutina, con su árbol entero en `definition`.

```
id, agent_id, client_id,
name,          -- "Cotización" (único por Buddy)
trigger,       -- "Cuando el cliente pide una cotización" (texto, se evalúa por contexto)
definition,    -- jsonb { nodes, edges }
enabled,       -- se prende/apaga sin borrarla
sort_order,    -- desempate si dos rutinas aplican al mismo mensaje
created_at, updated_at
```

El árbol va en un jsonb (como `agent_case_types.definition`) y no en tablas de nodos y flechas:
se guarda la rutina entera de una vez, nunca queda un árbol a medio escribir, y se valida con
`routineDefinitionSchema` (`src/schemas/routine.ts`) + `validateRoutine`
(`src/services/routine-validator.ts`).

```
nodes: [{ id, kind, position?, ...campos del tipo }]
edges: [{ from, to, branch?: 'yes' | 'no' | 'error' }]
```

### Tipos de nodo

| `kind` | Paso | Lo ejecuta | Campos |
|---|---|---|---|
| `start` | Inicio de la rutina (uno por rutina, fijo; muestra el disparador) | — | — |
| `ask` | Pedir dato (opcional, ver "Usar tool") | LLM pregunta y extrae | `var, label, type, hint?` |
| `tool` | Usar tool (una de `agent_tools` habilitadas del Buddy) | **Código** | `tool_id, save_as` |
| `condition` | Condición, con salida sí/no | Código o LLM | `mode: 'rule'` + `var, op, value?` · `mode: 'question'` + `question` |
| `reply` | Responder | LLM redacta | `instruction` |
| `handoff` | Delegar a un humano | **Código** | `message?, reason?` |

- **Condición `rule`** compara datos juntados (`monto > 200000`, `stock == 0`): código puro.
  **Condición `question`** ("¿el cliente está enojado?") la contesta un LLM con salida
  `sí/no`. Las dos quedan registradas con el valor que dieron.
- El `start` tiene una sola salida; `condition` tiene exactamente una `yes` y una `no`;
  `tool` puede tener una `error`; `handoff` no tiene salidas. Sin ciclos, todo alcanzable
  desde el inicio, y una condición `rule` solo puede usar un dato que junta un paso anterior.

### Estado por chat

**`chat_routine_runs`**: la rutina en curso de un chat. Puede haber una activa por chat como
máximo (índice parcial).

```
id, client_id, agent_id, chat_id, routine_id,
current_key,     -- en qué nodo está
vars jsonb,      -- datos juntados y resultados de tools
status: running | waiting_user | paused | done | cancelled | handed_off | expired,
started_at, updated_at
```

**`chat_routine_steps`**: una fila por paso ejecutado (`run_id, node_key, kind, input, output,
decision, created_at`). Es la trazabilidad: por qué arrancó la rutina, qué devolvió cada tool,
qué rama tomó y por qué delegó.

backend-js es el dueño de los datos, como con los casos: el run activo **viaja en el contexto
de cada turno** (igual que `case` en `runViaAgent`) y el runtime lo actualiza por API.

### Cómo llega al runtime

- `GET /api/agents/:id/runtime-config` suma `routines`: las rutinas **prendidas** del Buddy,
  cada una con sus nodos y aristas, ya validadas.
- El system message no cambia. Las Tareas siguen llegando como texto igual que hoy.

### El turno con rutinas (agente-tilegra)

Solo si el Buddy tiene al menos una rutina prendida. Si no tiene, el turno es el de siempre.

1. **Despachador del turno** (una llamada chica con salida estructurada; incluida, no cuenta
   como un uso aparte). Ve el mensaje, la
   conversación reciente, los disparadores de las rutinas y el run activo si hay. Devuelve una
   de estas decisiones:
   - `start:<routine_id>`: arranca una rutina (una sola; si aplicaran dos, gana la de menor
     `sort_order` y queda registrado como aviso, porque es un error de armado);
   - `continue`: el mensaje responde al paso pendiente;
   - `off_topic`: hay una rutina en curso y el cliente pregunta otra cosa;
   - `cancel`: el cliente pidió dejarlo;
   - `none`: no hay rutina, se atiende normal.
2. **Ejecutor** (código). Recorre nodos desde `current_key` hasta que tenga que esperar al
   cliente o termine:
   - `ask`: intenta extraer el dato del mensaje. Si falta, el LLM lo pregunta y el run queda
     en `waiting_user`.
   - `tool`: **la corre el código**. Antes, el LLM mira el esquema de la tool y detecta qué
     argumentos ya están en la conversación o en `vars` y cuáles faltan (salida estructurada:
     `{ tengo: {...}, falta: [...] }`). Si falta alguno, lo pide al cliente y el run queda en
     `waiting_user` en ese mismo nodo; cuando están todos, la corre. El resultado se guarda en
     `vars[save_as]`. Si falla, sigue la arista `error`; si no hay, delega.
     Por eso un nodo `ask` es opcional: sirve para pedir algo que ninguna tool necesita, o
     para forzar el orden en que se pregunta.
   - `condition`: evalúa y sigue la rama `yes` o `no`.
   - `reply`: el LLM redacta con la instrucción del nodo y `vars`, y el ejecutor sigue al
     próximo nodo (si no hay, `done`).
   - `handoff`: termina el run en `handed_off` y devuelve `escalated=true` con el motivo
     ("Rutina «Cotización» → paso «Sin stock»"). El mensaje al cliente es el `message` del
     nodo, si tiene.
3. **Interrupción** (`off_topic`). El Buddy responde *"¿Cancelamos la cotización o te respondo
   cuando terminemos?"* y el run queda `paused`. El próximo mensaje lo clasifica el
   despachador: `cancel` lo cancela y atiende la pregunta; `continue` retoma.
4. **Sin rutina** (`none`). Agente ReAct de siempre, con sus Tareas en el prompt.

El ejecutor se arma como un grafo LangGraph aparte del ReAct, y usa el mismo checkpointer y
`thread_id` para que la memoria de la conversación sea una sola.

### Rutinas detrás de un Coordinador

El Coordinador no tiene rutinas propias, pero cada Buddy que cuelga de él corre las suyas.

- **Cada rama se arma con su ejecutor de rutinas.** Hoy `build_router` arma cada rama con
  `build_react_agent` (`app/agent/router.py`). Pasa a armarla con el mismo envoltorio que un
  Buddy suelto: despachador + ejecutor + ReAct. Las rutinas de la rama vienen en su
  `runtime-config`, que `load_routes` ya carga.
- **Una rutina a medias fija la rama, por código.** Hoy el Coordinador mantiene la rama entre
  mensajes, pero lo decide el clasificador (LLM, "mantenela salvo cambio claro de tema"). Si
  el chat tiene un run activo (`running`, `waiting_user` o `paused`), el Coordinador **saltea
  el clasificador** y va directo a la rama dueña del run (`chat_routine_runs.agent_id`). Así
  un "el 4521" a mitad de una cotización no termina en otra rama. Quien decide si el mensaje
  sigue la rutina, la interrumpe o la cancela es el despachador de esa rama.
- **Cuando la rutina termina** (`done`, `cancelled`, `handed_off`, `expired`), el próximo
  mensaje vuelve a pasar por el clasificador como siempre.
- **El run es del Buddy de la rama**, no del Coordinador: `agent_id` del run, de los pasos, del
  learning y del motivo de la delegación es el de la rama.
- **Invalidación de cache:** editar una rutina de un Buddy rama tiene que invalidar también al
  Coordinador padre. `refreshAgentRuntimeCache` ya lo hace en cascada para cualquier cambio
  del hijo; hay que llamarlo desde el CRUD de rutinas.

### Delegar a un humano (unificado)

- La tool `transferir_conversacion` pasa a llamarse **`delegar_a_humano(motivo)`**. Hay que
  mantener el nombre viejo como alias en `_detect_escalation` mientras haya checkpoints con
  llamadas viejas en el historial.
- El nodo `handoff` y la tool terminan en el mismo lugar: `escalated=true` + motivo →
  backend-js → `/api/escalate`.
- `/api/escalate` recibe además `source` (`routine` | `buddy`) y, si viene de una rutina,
  `run_id` y `node_key`. El learning y el mail muestran la rutina y el paso.
- El `TRANSFER_BLOCK` del system message se reescribe con el nombre nuevo (es lo único del
  system message que cambia).

---

## Fases

### Fase 1: modelo de datos (sin cambio de comportamiento) — CÓDIGO HECHO
- Migración `db/migrations/routines.sql`: `agent_routines`, `chat_routine_runs` (con copia de
  la definición al arrancar, para que editar una rutina no rompa un chat a medias) y
  `chat_routine_steps`. RLS sin políticas, como los casos. Aplicada en producción el 2026-12-14.
- `src/schemas/routine.ts` (forma) y `src/services/routine-validator.ts` (reglas del árbol,
  función pura, 19 tests). Mensajes pensados para el dueño y el copiloto.
- `src/services/routines.service.ts` + `src/routes/routines.route.ts`:
  `GET/POST /api/agents/:agentId/routines`, `PATCH/DELETE /api/agents/:agentId/routines/:routineId`.
  422 con `issues` (con `node_id` para marcar el paso) si no valida; rechaza Coordinadores
  (409); refresca el runtime en cascada al guardar.
- **Chequeo de disparadores que se pisan:** al guardar una rutina prendida, una llamada a
  `gpt-5.4-mini` (`openaiService.findOverlappingTriggers`) compara su disparador con los de las
  otras rutinas prendidas del Buddy y devuelve `warnings`. Es un aviso, no bloquea; si el
  modelo falla se guarda sin aviso.
- `runtime-config` devuelve `routines` (prendidas y revalidadas contra las tools de hoy: si
  apagaron una tool que la rutina usa, esa rutina no se manda y queda en el log). El runtime
  todavía no lo lee.
- El proxy del dashboard hacia estas rutas va con el panel (Fase 5).

### Fase 2: Delegar a un humano unificado — REEMPLAZADA (2026-12-14)
> **Decisión del 2026-12-14: solo se delega a un humano a través de una Rutina.** El Buddy ya no
> tiene ninguna tool para delegar (se borró `app/tools/escalate.py` y `_detect_escalation`); su
> prompt dice que no puede pasar la conversación a una persona y que no lo ofrezca. En las
> respuestas públicas (preguntas de MercadoLibre, comentarios de Instagram/Facebook/TikTok), donde
> inventar es peor que no contestar, el Buddy contesta `SIN_RESPUESTA` y el código
> (`src/services/no-answer.ts`) deja la pregunta o el comentario para una persona, como antes.
> Lo que sigue describe la versión anterior, que llegó a estar en main.

- agente-tilegra: la tool pasa a ser `delegar_a_humano` (`app/tools/escalate.py`). **Durante la
  transición el Buddy tiene las dos** (`delegar_a_humano` y `transferir_conversacion`, que hace
  lo mismo) y `_detect_escalation` reconoce los dos nombres. `/invoke` devuelve
  `escalation_source: 'buddy'`. 316 tests en verde (4 nuevos en `tests/test_escalate.py`).
- backend-js: `TRANSFER_BLOCK` y los prompts de MercadoLibre y comentarios de Zernio nombran
  `delegar_a_humano`; `runViaAgent` manda `source`, `routine_run_id` y `routine_node_key` a
  `/api/escalate`.
- dashboard: `/api/escalate` recibe esos campos; el mail muestra el origen ("El Buddy no pudo
  resolverlo" o "Rutina «X» (paso Y)") y escapa el HTML. **Si delegó una Rutina no se guarda
  learning**: es lo que el dueño diseñó, no algo que el Buddy no supo resolver (el rastro queda
  en `chat_routine_steps`).
- **Orden de deploy:** agente-tilegra primero (ya acepta los dos nombres), después backend-js y
  dashboard en cualquier orden.
- **Después del deploy:** cuando pase el TTL de la config del runtime, sacar
  `transferir_conversacion` de `ESCALATE_TOOLS` (dejarla en `ESCALATE_TOOL_NAMES` mientras haya
  historiales con llamadas viejas no hace daño).

### Fase 3: ejecutor en agente-tilegra — CÓDIGO HECHO (sin commitear ni deployar)
- **Cómo corre:** la rutina se ejecuta POR FUERA del grafo del Buddy (`app/routines/turn.py`,
  llamado desde `/invoke`). El intercambio se escribe en el mismo hilo con `aupdate_state`
  (como `model` en un ReAct, como la rama en un Coordinador), igual que la poda de imágenes. No
  cambia la topología de ningún grafo ni el historial de los chats existentes. Un Buddy sin
  rutinas y sin rutina en curso no pasa por nada de esto.
- **Despachador** (`brain.py`, salida estructurada): sin rutina en curso, ¿arranca alguna? (ve
  los disparadores de todas las ramas si es un Coordinador). Con rutina en curso: continuar /
  otro tema / cancelar. Si falla: sin rutina en curso se atiende normal; con rutina en curso,
  se sigue.
- **Ejecutor** (`executor.py`): recorre desde `current_key` hasta esperar al cliente o
  terminar. Antes de correr una herramienta el modelo arma los argumentos con lo que ya se sabe
  y, además, el código chequea los obligatorios del esquema: si falta alguno, se pide y la
  herramienta no corre. Las herramientas se arman igual que para el Buddy (`toolbox.py`:
  `load_api_tools` por `tool_id`, `load_composio_tools` por `composio_slug`, con los argumentos
  fijos del dueño), con cache por agente que se invalida con el agente.
- **Paso "Usar herramienta" con Composio:** el paso acepta `tool_id` (agent_tools) **o**
  `composio_slug` (agentprops.mcp_toolkits), porque las acciones de Composio (Sheets, Gmail…)
  no viven en agent_tools. Cambiado también en el esquema y el validador de backend-js.
- **Guardado** (`store.py`): un `PUT /api/chats/:chatId/routine-run` por turno (backend-js,
  `src/routes/routine-runs.route.ts`), con el run y los pasos. El run activo viaja en
  `context.routine` (lo agrega `runViaAgent`). Si el guardado falla, se responde igual y queda
  en el log.
- **Coordinador:** la rutina es de la rama (agent_id del run). Con rutina en curso no se llama
  al clasificador; al arrancar una, el hilo queda con `ruta` en esa rama. Si sacaron la rama
  dueña del equipo, la rutina se cancela y se atiende normal.
- **Delegar:** devuelve `escalated` + `escalation_source: 'routine'` + `routine_run_id` +
  `routine_node_key`.
- Tests: 20 nuevos en `tests/test_routines.py` (orden de pasos, dato faltante y retomar,
  herramienta con datos faltantes, falla con y sin «si falla», herramienta que ya no está,
  condiciones por regla y por pregunta, pausa/cancelar/seguir, Coordinador). Suite: 335 en
  verde, ruff limpio.
- **Límites conocidos de v1:** los adjuntos de un mensaje que atiende una rutina no se miran (la
  rutina trabaja con el texto); el laboratorio del copiloto (`app/copilot/validate.py`) prueba
  el Buddy sin rutinas.

### Fase 4: interrupciones y vencimiento — HECHO junto con la fase 3
- Otro tema → `paused` + "¿Cancelamos «X» o te respondo cuando terminemos?" (texto fijo). En
  pausa: seguir retoma; cancelar (u otro tema de nuevo) cancela y el Buddy responde lo que había
  quedado pendiente. Si se sigue y la rutina termina, el Buddy responde lo pendiente después del
  último mensaje de la rutina.
- Vencimiento **sin job**: `routineRunsService.getActive` marca `expired` una rutina con más de
  24 h sin movimiento (`RUN_TTL_HOURS`) al leerla.

### Fase 5: panel Rutinas en el dashboard — CÓDIGO HECHO (sin probar en el navegador)
- Tab **"Rutinas"** después de Tareas en General, Gestor de casos y Turnos (no en Coordinador),
  en `lib/buddy-kinds.ts`. Componente `components/agents/tabs/rutinas-tab.tsx`: lista con
  nombre, disparador, cantidad de pasos, switch prendida/apagada, editar y borrar (con
  confirmación). Ayuda: Rutinas = pasos que se cumplen siempre; Tareas = guía a criterio.
- Editor `components/agents/rutinas/routine-editor.tsx` (React Flow, como Tareas): nombre,
  disparador, canvas con los 5 tipos de paso, salidas sí/no de la condición y «si falla» de la
  herramienta (punto de la derecha), "Agregar paso" que lo cuelga del paso seleccionado, panel
  lateral para editar el paso. Guardado con botón: los `issues` del backend se marcan en rojo
  sobre el paso (`node_id`) y los `warnings` (disparadores que se pisan) quedan como aviso. El
  nombre del dato se arma solo desde la etiqueta hasta que el dueño lo edita.
- Selector de herramientas: las propias habilitadas (`/api/agents/[id]/tools`) y las acciones de
  Composio elegidas (`/api/agents/[id]/toolkits`).
- Proxy `app/api/agents/[id]/rutinas` (GET/POST) y `[routineId]` (PATCH/DELETE).
- Bandeja: `components/routine-panel.tsx` al lado del panel del caso (rutina en curso o de las
  últimas 24 h: estado, paso actual, qué espera, datos juntados y los pasos con su decisión).
  Lee `GET /api/chats/:chatId/routine-run?client_id=` de backend-js vía
  `app/api/unipile/chats/[id]/routine`.
- "Probar rutina": no hizo falta nada aparte. El Test del Buddy pasa por `run-turn` →
  `runViaAgent`, que ya corre las rutinas.
- Typecheck y lint del dashboard limpios. **Falta probarlo en el navegador.**

### Fase 6: copiloto
- Es la forma principal de crear rutinas (las plantillas van a desaparecer y no traen rutinas).
- El copiloto arma rutinas a partir de lo que el cliente describe en palabras, empezando por
  un borrador mínimo (ver la memoria "Copiloto: de menos a más"): crear, editar, prender/apagar
  y borrar rutinas, usando la misma API y el mismo validador que el panel.
- Sabe elegir entre una Tarea (guía) y una Rutina (pasos fijos), y no ofrece Rutinas en un
  Coordinador.
- Corre el chequeo de disparadores que se pisan y, si salta, se lo dice al cliente antes de
  guardar.

**Hecho (código sin commitear).** Acción `configure_routines` en agente-tilegra
(`app/copilot/routines.py` + cableado en `app/copilot/graph.py`):
- El LLM devuelve solo lo que dijo el dueño (`RoutineChange`: op, nombre, disparador, pasos; una
  condición lleva su rama "no" como lista de pasos). El código arma nodos, flechas, nombres de datos
  y posiciones. Si falta algo (sin pasos, condición sin rama "no" o sin "sí", herramienta que no
  existe o es ambigua, nombre repetido), se pregunta y no se completa.
- Las herramientas se eligen por clave (`id:12` / `c:SLUG`) de la misma lista que muestra el panel.
- Tarjeta de aprobación con los pasos en texto; recién con la aprobación se llama al endpoint del
  panel. Si el validador rechaza, se le dicen al dueño los mensajes de `issues`.
- Cambio respecto de lo planeado: el aviso de disparadores que se pisan llega **después** de
  guardar (lo calcula backend-js al guardar), y se le muestra al dueño en el "Listo…".
- Coordinador: responde que las rutinas van en los Buddies del equipo.
- Tests: `tests/test_copilot_routines.py` (11) + 2 de grafo en `tests/test_copilot_kinds.py`.

### Fase 7: piloto
- Un cliente real con una rutina de cotización y una rutina que delega.

---

## Preguntas cerradas (2026-12-14)

1. **Argumentos de las tools:** los detecta el Buddy (qué tiene y qué falta) y pide lo que
   falta. Sin mapeo manual.
2. **Coordinador:** no tiene Rutinas propias; las de los Buddies que cuelgan de él sí corren, y una rutina a medias fija la rama por código.
3. **Dos rutinas para el mismo mensaje:** arranca una sola; que se pisen es un error de
   armado y se avisa al guardar.
4. **Costo:** incluido, no se cobra aparte.
5. **Plantillas:** no traen rutinas (van a desaparecer). El copiloto tiene que poder armarlas.

## Cambios después del piloto (2026-12-14)
- **"Pedir dato" con varios datos:** el nodo `ask` tiene `fields: [{var, label, type, hint?}]` (1 a 10).
  El Buddy los pide juntos y después pide solo los que faltan. La forma vieja (un dato suelto en el
  nodo) se sigue aceptando: el esquema la pasa a `fields`, y el runtime también la entiende (una
  rutina a medias guarda la copia de cuando arrancó).
- **Instrucción en "Usar herramienta":** `instruction` opcional ("mandame un mail a mí con
  {{nombre}} y {{email}}"). El runtime la pasa al armar los argumentos, con los datos ya puestos.
- **`{{dato}}` en los textos:** en la instrucción de la herramienta, en "Responder", en el mensaje y
  el motivo de "Delegar" y en la pregunta de una condición. El validador exige que cada `{{dato}}`
  se junte en un paso anterior. El editor muestra los datos de los pasos de arriba para sumarlos
  con un toque, y el copiloto pregunta si nombra un dato que no existe.
