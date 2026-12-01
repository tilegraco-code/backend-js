-- Funciones del Buddy y su validación (copiloto → "Validar y mejorar").
-- { "items": [ { "id", "text", "kind": "info"|"action"|"handoff", "caps": [capability_id],
--               "status": "ok"|"missing"|"pending"|"untested", "tests": [{ "q", "a", "approved", "at" }] } ],
--   "facts": { requisito: { "answer", "task_key", "at" } } }
-- Lo escribe el copiloto (PATCH /api/agents/:id { goals }). El runtime no lo lee: los datos que
-- hacen falta para responder se guardan como Tareas o Conocimiento del Buddy.
alter table public.agentprops
  add column if not exists goals jsonb;
