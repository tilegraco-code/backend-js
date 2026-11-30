// Lógica pura de templates de WhatsApp: validar lo que carga el cliente, armar los
// componentes que espera Meta y completar variables. Sin I/O, para testear.
import type { ZernioTemplate, ZernioTemplateComponent } from './zernio-api.service';

export const TEMPLATE_LANGUAGES = ['es_AR', 'es', 'es_ES', 'es_MX', 'en', 'en_US', 'pt_BR'] as const;
export const TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY'] as const;

export type TemplateInput = {
  name: string;
  category: (typeof TEMPLATE_CATEGORIES)[number];
  language: string;
  header?: string | null;
  body: string;
  footer?: string | null;
  /** Un ejemplo por variable del cuerpo, en orden ({{1}}, {{2}}, …). Meta los exige para revisar. */
  examples?: string[];
};

export type TemplateSummary = {
  name: string;
  language: string;
  status: string;
  category: string | null;
  header: string | null;
  body: string;
  footer: string | null;
  /** Cantidad de variables del cuerpo. */
  variables: number;
  rejected_reason: string | null;
};

const VAR_RE = /\{\{\s*(\d+)\s*\}\}/g;

/** Números de variable usados en el texto, sin repetir y ordenados. */
export function variableNumbers(text: string): number[] {
  const nums = new Set<number>();
  for (const m of text.matchAll(VAR_RE)) nums.add(Number(m[1]));
  return [...nums].sort((a, b) => a - b);
}

/**
 * Valida y arma los componentes para POST /v1/whatsapp/templates. Devuelve el primer
 * error en castellano, listo para mostrar.
 */
export function buildTemplateComponents(
  input: TemplateInput,
): { ok: true; components: ZernioTemplateComponent[] } | { ok: false; error: string } {
  const name = input.name.trim();
  if (!/^[a-z][a-z0-9_]*$/.test(name) || name.length > 512) {
    return { ok: false, error: 'El nombre solo puede tener minúsculas, números y guiones bajos, y tiene que empezar con una letra.' };
  }
  if (!TEMPLATE_CATEGORIES.includes(input.category)) {
    return { ok: false, error: 'Categoría inválida.' };
  }
  if (!(TEMPLATE_LANGUAGES as readonly string[]).includes(input.language)) {
    return { ok: false, error: 'Idioma no soportado.' };
  }

  const body = input.body.trim();
  if (!body) return { ok: false, error: 'El cuerpo no puede estar vacío.' };
  if (body.length > 1024) return { ok: false, error: 'El cuerpo admite hasta 1024 caracteres.' };

  const nums = variableNumbers(body);
  if (nums.some((n, i) => n !== i + 1)) {
    return { ok: false, error: 'Las variables tienen que ser consecutivas desde {{1}}: {{1}}, {{2}}, {{3}}…' };
  }
  // Meta rechaza templates que empiezan o terminan con una variable.
  if (/^\{\{\s*\d+\s*\}\}/.test(body) || /\{\{\s*\d+\s*\}\}$/.test(body)) {
    return { ok: false, error: 'El cuerpo no puede empezar ni terminar con una variable.' };
  }
  const examples = (input.examples ?? []).map((e) => e.trim());
  if (examples.length < nums.length || examples.slice(0, nums.length).some((e) => !e)) {
    return { ok: false, error: 'Completá un ejemplo para cada variable: Meta lo usa para revisar el template.' };
  }

  const header = input.header?.trim() || null;
  if (header && (header.length > 60 || variableNumbers(header).length > 0)) {
    return { ok: false, error: 'El encabezado admite hasta 60 caracteres y sin variables.' };
  }
  const footer = input.footer?.trim() || null;
  if (footer && (footer.length > 60 || variableNumbers(footer).length > 0)) {
    return { ok: false, error: 'El pie admite hasta 60 caracteres y sin variables.' };
  }

  const components: ZernioTemplateComponent[] = [];
  if (header) components.push({ type: 'header', format: 'text', text: header });
  components.push(
    nums.length
      ? { type: 'body', text: body, example: { body_text: [examples.slice(0, nums.length)] } }
      : { type: 'body', text: body },
  );
  if (footer) components.push({ type: 'footer', text: footer });
  return { ok: true, components };
}

function componentText(t: ZernioTemplate, type: string): string | null {
  const c = (t.components ?? []).find((x) => (x.type ?? '').toUpperCase() === type);
  return typeof c?.text === 'string' ? c.text : null;
}

export function summarizeTemplate(t: ZernioTemplate): TemplateSummary {
  const body = componentText(t, 'BODY') ?? '';
  return {
    name: t.name,
    language: t.language,
    status: (t.status ?? 'UNKNOWN').toUpperCase(),
    category: t.category ?? null,
    header: componentText(t, 'HEADER'),
    body,
    footer: componentText(t, 'FOOTER'),
    variables: variableNumbers(body).length,
    rejected_reason: t.rejected_reason ?? null,
  };
}

/** Texto final del cuerpo con las variables completadas, para guardar en la bandeja. */
export function renderTemplate(summary: Pick<TemplateSummary, 'header' | 'body' | 'footer'>, params: string[]): string {
  const body = summary.body.replace(VAR_RE, (_, n: string) => params[Number(n) - 1] ?? `{{${n}}}`);
  return [summary.header, body, summary.footer].filter(Boolean).join('\n\n');
}

/** Primer nombre del contacto para la variable de un seguimiento. */
export function firstName(contactName: string | null | undefined): string {
  const first = (contactName ?? '').trim().split(/\s+/)[0] ?? '';
  // Un teléfono o un placeholder no sirven como saludo, y Meta rechaza un parámetro vacío.
  if (!first || /^\+?\d+$/.test(first) || first === 'Usuario') return 'cliente';
  return first;
}
