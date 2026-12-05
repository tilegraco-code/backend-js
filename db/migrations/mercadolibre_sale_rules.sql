-- Aviso de venta por publicación.
--
-- `sale_template` sigue siendo la regla "default". `sale_rules` agrega excepciones por
-- publicación (item_id de ML, p.ej. MLA123456789). Cada regla hace una de dos cosas:
--
--   { "item_id": "MLA123", "item_title": "…", "action": "template", "template": "¡Hola {comprador}!…" }
--   { "item_id": "MLA456", "item_title": "…", "action": "skip" }
--
-- "skip" = no mandar nada para esa publicación, aunque haya default.
-- `item_title` es solo para mostrar en el dashboard: el {producto} del mensaje sale
-- siempre de la orden.
--
-- jsonb y no una tabla aparte: se edita entera junto con el resto de la config del
-- canal, en un solo upsert, y son pocas reglas por cuenta (el dashboard pone tope).

alter table public.mercadolibre_settings
  add column if not exists sale_rules jsonb not null default '[]'::jsonb;

alter table public.mercadolibre_settings
  drop constraint if exists mercadolibre_settings_sale_rules_array;
alter table public.mercadolibre_settings
  add constraint mercadolibre_settings_sale_rules_array check (jsonb_typeof(sale_rules) = 'array');

comment on column public.mercadolibre_settings.sale_rules is
  'Excepciones del aviso de venta por publicación: [{item_id, item_title, action: "template"|"skip", template}]. Si un item de la orden tiene regla, gana sobre sale_template (la default). "skip" = no mandar nada.';
