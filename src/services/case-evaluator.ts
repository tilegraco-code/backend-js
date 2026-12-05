// Evaluador de requisitos de un caso: qué datos y documentos faltan, qué no se lee y qué no
// coincide. Ver docs/documentos-y-casos-plan.md.
//
// Función PURA, sin I/O. Es la única implementación del sistema: el runtime y el dashboard
// reciben su resultado, no lo recalculan. Por eso vive aislada y con tests.
import {
  DATA_REF,
  type CaseRequirements,
  type Check,
  type Condition,
  type DataField,
  type DocumentRequirement,
} from '../schemas/case-definition';
import {
  evaluateDataFields,
  formatDate,
  formatValue,
  isEmpty,
  normalize,
  sameValue,
  toDate,
  type DataFieldsEvaluation,
} from './data-fields';

// `normalize` se usa desde cases.service para comparar valores; se sigue exportando desde acá.
export { normalize };

/** Lo mínimo de un documento de `chat_documents` que necesita la evaluación. */
export type EvaluableDocument = {
  id: number;
  doc_type: string | null;
  status: 'pending' | 'processing' | 'ready' | 'failed' | 'skipped';
  legible: boolean | null;
  issues: string[] | null;
  extracted: Record<string, unknown> | null;
  duplicate_of: number | null;
  /** Un failed con reintentos pendientes todavía puede llegar a ready. */
  retrying?: boolean;
};

export type CaseEvaluation = {
  complete: boolean;
  missing_data: DataFieldsEvaluation['missing_data'];
  invalid_data: DataFieldsEvaluation['invalid_data'];
  missing_documents: { type: string; label: string; hint?: string; have: number; need: number }[];
  illegible: { document_id: number; type: string; label: string; issues: string[] }[];
  failed_checks: { document_id: number; type: string; label: string; message: string }[];
  /** Checks que no se pueden evaluar porque falta el dato del caso contra el que se comparan. */
  pending_checks: { type: string; label: string; waiting_for: string }[];
  /** Documentos del chat que todavía se están procesando: pueden ser cualquier cosa. */
  processing: number;
};

type CheckOutcome = { result: 'pass' } | { result: 'fail'; message: string } | { result: 'pending'; waitingFor: string };

export function evaluateCase(
  requirements: CaseRequirements,
  data: Record<string, unknown>,
  documents: EvaluableDocument[],
): CaseEvaluation {
  const { definition, catalog } = requirements;
  const fields = new Map(definition.data.map((f) => [f.key, f]));

  const evaluation: CaseEvaluation = {
    complete: false,
    missing_data: [],
    invalid_data: [],
    missing_documents: [],
    illegible: [],
    failed_checks: [],
    pending_checks: [],
    processing: 0,
  };

  // 1. Datos (motor compartido: src/services/data-fields.ts) --------------------------------
  const datos = evaluateDataFields(definition.data, data);
  evaluation.missing_data = datos.missing_data;
  evaluation.invalid_data = datos.invalid_data;

  // 2. Documentos -------------------------------------------------------------------------------
  const originals = documents.filter((d) => d.duplicate_of == null);
  evaluation.processing = originals.filter(
    (d) => d.status === 'pending' || d.status === 'processing' || (d.status === 'failed' && d.retrying),
  ).length;

  for (const req of definition.documents) {
    if (!req.when.every((c) => conditionHolds(c, data))) continue;

    const label = req.label ?? catalog[req.type]?.label ?? req.type;
    const ofType = originals.filter((d) => d.status === 'ready' && d.doc_type === req.type);
    const legible = ofType.filter((d) => d.legible !== false);

    for (const d of ofType) {
      if (d.legible === false) {
        evaluation.illegible.push({ document_id: d.id, type: req.type, label, issues: d.issues ?? [] });
      }
    }

    if (legible.length < req.min) {
      evaluation.missing_documents.push({
        type: req.type,
        label,
        hint: req.hint,
        have: legible.length,
        need: req.min,
      });
    }

    if (req.checks.length === 0 || legible.length === 0) continue;
    evaluateChecks(req, label, legible, data, fields, catalog, evaluation);
  }

  evaluation.complete =
    evaluation.missing_data.length === 0 &&
    evaluation.invalid_data.length === 0 &&
    evaluation.missing_documents.length === 0 &&
    evaluation.failed_checks.length === 0 &&
    evaluation.pending_checks.length === 0 &&
    evaluation.processing === 0;

  return evaluation;
}

/**
 * Alcanza con que UN documento del tipo pase todos los checks. Si ninguno pasa, se informan
 * las fallas de todos (el cliente puede haber mandado dos cédulas y solo una es la del auto).
 * Si alguno queda pendiente de un dato del caso, se informa eso en vez de una falla.
 */
function evaluateChecks(
  req: DocumentRequirement,
  label: string,
  docs: EvaluableDocument[],
  data: Record<string, unknown>,
  fields: Map<string, DataField>,
  catalog: CaseRequirements['catalog'],
  evaluation: CaseEvaluation,
): void {
  const failures: CaseEvaluation['failed_checks'] = [];
  const waiting = new Set<string>();

  for (const doc of docs) {
    const outcomes = req.checks.map((check) => runCheck(check, doc, data, fields, catalog[req.type], label));
    if (outcomes.every((o) => o.result === 'pass')) return;

    for (const o of outcomes) {
      if (o.result === 'fail') failures.push({ document_id: doc.id, type: req.type, label, message: o.message });
      if (o.result === 'pending') waiting.add(o.waitingFor);
    }
  }

  if (waiting.size > 0) {
    for (const w of waiting) evaluation.pending_checks.push({ type: req.type, label, waiting_for: w });
    return;
  }
  evaluation.failed_checks.push(...failures);
}

function runCheck(
  check: Check,
  doc: EvaluableDocument,
  data: Record<string, unknown>,
  fields: Map<string, DataField>,
  docType: CaseRequirements['catalog'][string] | undefined,
  docLabel: string,
): CheckOutcome {
  const fieldLabel = docType?.fields.find((f) => f.key === check.field)?.label ?? check.field;
  const fieldType = docType?.fields.find((f) => f.key === check.field)?.type;
  const actual = doc.extracted?.[check.field];

  // El dato del caso contra el que se compara todavía no está: no es una falla.
  let expected: unknown = check.value;
  let expectedLabel = formatValue(check.value);
  const ref = typeof check.value === 'string' ? DATA_REF.exec(check.value) : null;
  if (ref) {
    const key = ref[1];
    expected = data[key];
    const refField = fields.get(key);
    if (isEmpty(expected)) return { result: 'pending', waitingFor: refField?.label ?? key };
    expectedLabel = `${formatValue(expected)}, ${refField ? `el dato «${refField.label}» del caso` : key}`;
  }

  if (isEmpty(actual)) {
    return {
      result: 'fail',
      message: check.message ?? `No se puede leer «${fieldLabel}» en ${quoted(docLabel)}`,
    };
  }
  if (check.op === 'exists') return { result: 'pass' };

  const fail = (message: string): CheckOutcome => ({ result: 'fail', message: check.message ?? message });

  switch (check.op) {
    case 'equals':
      return sameValue(actual, expected, fieldType)
        ? { result: 'pass' }
        : fail(`«${fieldLabel}» en ${quoted(docLabel)} es ${formatValue(actual)} y no coincide con ${expectedLabel}`);
    case 'not_equals':
      return !sameValue(actual, expected, fieldType)
        ? { result: 'pass' }
        : fail(`«${fieldLabel}» en ${quoted(docLabel)} no puede ser ${expectedLabel}`);
    case 'in': {
      const list = Array.isArray(expected) ? expected : [];
      return list.some((v) => sameValue(actual, v, fieldType))
        ? { result: 'pass' }
        : fail(`«${fieldLabel}» en ${quoted(docLabel)} es ${formatValue(actual)}, que no es un valor aceptado`);
    }
    case 'after':
    case 'before': {
      const a = toDate(actual);
      const b = toDate(expected);
      if (a == null) return fail(`No se puede leer la fecha «${fieldLabel}» en ${quoted(docLabel)}`);
      if (b == null) return fail(`La fecha contra la que se compara «${fieldLabel}» no es válida`);
      const ok = check.op === 'after' ? a > b : a < b;
      const word = check.op === 'after' ? 'posterior' : 'anterior';
      return ok
        ? { result: 'pass' }
        : fail(`«${fieldLabel}» en ${quoted(docLabel)} es ${formatDate(a)} y tiene que ser ${word} a ${formatDate(b)}`);
    }
  }
}

function conditionHolds(condition: Condition, data: Record<string, unknown>): boolean {
  const key = DATA_REF.exec(condition.field)?.[1];
  const value = key ? data[key] : undefined;
  switch (condition.op) {
    case 'exists':
      return !isEmpty(value);
    case 'equals':
      return !isEmpty(value) && sameValue(value, condition.value);
    case 'not_equals':
      // Sin el dato no se sabe: el requisito no aplica todavía (el dato ya figura como faltante).
      return !isEmpty(value) && !sameValue(value, condition.value);
    case 'in':
      return !isEmpty(value) && Array.isArray(condition.value) && condition.value.some((v) => sameValue(value, v));
  }
}

function quoted(label: string): string {
  return `«${label}»`;
}
