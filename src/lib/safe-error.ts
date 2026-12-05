// Errores para loguear SIN el contenido del pedido. Los logs van a Betterstack.
//
// Hace falta en lo que toca datos de salud (Turnos): un error de googleapis trae el request
// entero (la descripción del evento lleva el DNI) y uno de Postgres puede traer en `details` los
// valores de la fila ("Failing row contains (...)"). Acá queda solo qué falló.
export function safeErr(err: unknown): { name?: string; message: string; code?: string | number; status?: number } {
  const e = err as { name?: string; message?: string; code?: string | number; status?: number; response?: { status?: number } };
  return {
    name: e?.name,
    message: String(e?.message ?? err).slice(0, 300),
    code: e?.code,
    status: e?.status ?? e?.response?.status,
  };
}
