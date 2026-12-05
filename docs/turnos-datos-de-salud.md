# Turnos médicos: qué datos tratamos y qué hay que revisar

Para: revisión legal antes de ofrecer el Buddy de Turnos a consultorios.
Estado al 2026-12-05. Esto describe cómo funciona el producto; no es una opinión legal.

## Qué hace el producto

Un consultorio conecta su WhatsApp (u otro canal) y su Google Calendar. El "Buddy de Turnos" conversa con los pacientes, les ofrece horarios libres, les pide algunos datos, anota el turno en el calendario del consultorio y le da al paciente un código para cambiarlo o cancelarlo. Opcionalmente, el paciente puede mandar órdenes o estudios para que los vea el profesional.

## Roles

- **Consultorio:** responsable de la base de datos. Decide para qué se usan los datos, qué se pide y por cuánto tiempo se guarda.
- **Tilegra:** presta el servicio de tratamiento por cuenta del consultorio (art. 25, Ley 25.326). No usa los datos para otra cosa, no los cruza entre clientes y no entrena modelos con ellos.

## Qué datos se tratan

| Dato | Dónde queda | Hasta cuándo |
|---|---|---|
| Nombre, DNI | Tabla `appointments` (Tilegra) y descripción del evento (calendario del consultorio) | Tilegra: plazo de retención (90 días después del turno por defecto, configurable entre 7 y 3650). Calendario: lo decide el consultorio. |
| Cobertura y número de afiliado (si el consultorio atiende obras sociales) | Igual que arriba | Igual que arriba |
| Datos extra que agregue el consultorio (ej. fecha de nacimiento) | Igual que arriba | Igual que arriba |
| Prestación, profesional, fecha y hora del turno | `appointments` y calendario | El turno queda sin datos de la persona después del plazo |
| Órdenes, estudios o fotos que manda el paciente | Almacenamiento privado de Tilegra | Se borran al vencer el plazo |
| La conversación (texto) | Historial de chats de Tilegra | **Hoy no tiene plazo propio para Turnos.** Ver preguntas. |

Un turno con un profesional ya revela información de salud (dato sensible, art. 2): por eso todo lo anterior se trata como sensible, no solo los estudios.

El motivo de consulta y los síntomas **no se piden** por defecto, y el Buddy tiene la instrucción de no dar diagnósticos.

## Proveedores que intervienen

| Proveedor | Qué recibe | Dónde |
|---|---|---|
| Supabase (base de datos y almacenamiento) | Todo lo de la tabla de arriba | EE. UU. (us-east-2) |
| OpenAI (modelo de lenguaje) | El texto de la conversación, incluidos nombre, DNI y cobertura cuando el paciente los escribe. **No** recibe el contenido de órdenes ni estudios. | EE. UU. |
| Google (Calendar) | El turno con los datos del paciente, en la cuenta del propio consultorio | Según la cuenta de Google del consultorio |
| Proveedor del canal (WhatsApp vía Zernio o Evolution; Instagram/Messenger) | Los mensajes, como cualquier chat | Según el proveedor |
| Betterstack (registros técnicos) | Registros de errores. En Turnos se registran sin datos del paciente. | EE. UU. |
| LangSmith (trazado de conversaciones para depuración) | **Nada** de las conversaciones de Turnos: está apagado para esos chats | — |

## Medidas que ya están

- **Consentimiento informado:** antes de pedir el primer dato, el Buddy da un aviso que explica para qué se usan los datos. El consultorio puede ajustar el texto.
- **Archivos que el modelo no ve:** las órdenes y estudios se guardan para el profesional. El modelo de lenguaje no los abre, no los describe y no los lee: solo sabe que llegó un archivo.
- **Acceso:** los datos de los pacientes no son accesibles desde el navegador. Se leen desde el servidor, verificando que el usuario sea del consultorio. Cada archivo se abre con un link que vence en 60 segundos.
- **Retención:** todos los días se borran los datos del paciente y sus archivos de los turnos que pasaron el plazo.
- **Registros técnicos:** los errores de Turnos se registran sin el contenido de los pedidos.

## Preguntas para la revisión legal

1. **Contrato con el consultorio.** ¿Qué tiene que decir el contrato de prestación de servicios de tratamiento (art. 25)? Por ejemplo: finalidad, confidencialidad, devolución o destrucción al terminar, subencargados.
2. **Datos alojados en EE. UU.** Supabase, OpenAI y Betterstack están en EE. UU. ¿Alcanza con cláusulas contractuales (Disposición 60/2016 de la AAIP) o hace falta además el consentimiento expreso del paciente? Si hace falta el consentimiento, ¿alcanza con el aviso del Buddy o tiene que ser una aceptación explícita ("¿Aceptás?")?
3. **Texto del aviso por defecto:** *"Para darte el turno te voy a pedir algunos datos. Los usamos solo para gestionar tu turno con el consultorio y se borran después de la consulta."* ¿Es suficiente? ¿Qué falta (responsable, derechos de acceso y rectificación, dónde ejercerlos)?
4. **Inscripción de la base de datos.** ¿El consultorio tiene que inscribirla en el Registro Nacional de Bases de Datos de la AAIP? ¿Tilegra, como prestador, tiene alguna obligación de registro propia?
5. **Historial de la conversación.** Hoy los chats de Turnos se guardan como cualquier chat, sin plazo propio, y pueden contener DNI o lo que el paciente cuente. ¿Hay que aplicarles el mismo plazo de borrado que a los datos del turno?
6. **Plazo por defecto.** Elegimos 90 días después del turno. ¿Es razonable, o hay alguna obligación de conservar más o menos (por ejemplo, por facturación a obras sociales)?
7. **Ley 26.529 (derechos del paciente).** Entendemos que un turno no es historia clínica. ¿Es correcto, también cuando el paciente manda estudios?
8. **Módulos que se pueden apagar.** El consultorio puede apagar el aviso de privacidad y el borrado automático (le mostramos una advertencia si es de salud). ¿Alcanza con advertir, o en salud tendríamos que impedir que se apaguen?
9. **Fichas de pacientes (módulo opcional, apagado por defecto).** El consultorio puede guardar una ficha por paciente (nombre, DNI, cobertura y datos extra) para que no tenga que repetirlos en cada turno. El Buddy solo muestra la ficha a quien escribe desde el mismo número desde el que reservó. Al borrarla se borran también los datos de sus turnos. La ficha **no** se borraría con el plazo de los turnos: queda hasta que el consultorio la borra o el paciente lo pide. ¿Es aceptable? ¿Hace falta un plazo máximo, o un consentimiento aparte para guardarla?
