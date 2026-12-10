-- Indicador de "escribiendo…" (tres puntitos) en el snippet web, configurable por canal.
-- Prendido por default, también para los snippets que ya existen.
-- Aplicar ANTES de deployar dashboard-tilegra: sus rutas ya leen esta columna.

alter table public.web_snippets
  add column if not exists typing_indicator boolean not null default true;

comment on column public.web_snippets.typing_indicator is
  'Mostrar los tres puntitos en el widget desde que el visitante escribe hasta que llega la respuesta.';
