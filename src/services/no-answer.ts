// "No sé qué responder" en las respuestas públicas (preguntas de MercadoLibre, comentarios).
//
// El Buddy ya no tiene una tool para delegar: a una persona se pasa solo con el paso "Delegar a un
// humano" de una Rutina (ver docs/rutinas-plan.md). Pero en una respuesta que ve todo el mundo,
// inventar es peor que no contestar. Por eso ahí se le pide que conteste solo esta marca, y el
// código la detecta y deja el comentario o la pregunta para que lo responda una persona.

export const NO_ANSWER = 'SIN_RESPUESTA';

export const NO_ANSWER_RULE =
  `Si no tenés la información para responder con seguridad, respondé SOLO ${NO_ANSWER} (sin nada más) ` +
  'en lugar de inventar: queda para que lo responda una persona del equipo.';

/** ¿El Buddy dijo que no sabe? Si la marca aparece en cualquier parte, no se publica nada. */
export function isNoAnswer(text: string | null | undefined): boolean {
  return (text ?? '').toUpperCase().includes(NO_ANSWER);
}
