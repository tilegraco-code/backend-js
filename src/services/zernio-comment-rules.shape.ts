// Campañas por palabra clave en comentarios: coincidencia de palabra y de publicación.
// Sin I/O, para testear. Ver db/migrations/zernio_comment_rules.sql.

export type CommentRule = {
  id: number;
  keyword: string;
  private_message: string;
  public_reply: string | null;
  post_url: string | null;
  file_name: string | null;
  file_token: string | null;
  enabled: boolean;
};

/** Minúsculas y sin tildes: "TIEMPO", "Tiempo" y "tiémpo" son lo mismo. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

/** Palabras del texto (letras y números unicode), ya normalizadas. */
function words(text: string): string[] {
  return normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * true si la palabra (o frase) clave aparece como palabra(s) completa(s): "tiempo!!" y
 * "quiero TIEMPO 🙌" coinciden con TIEMPO; "pasatiempo" no.
 */
export function matchesKeyword(comment: string, keyword: string): boolean {
  const kw = words(keyword);
  if (!kw.length) return false;
  const w = words(comment);
  for (let i = 0; i + kw.length <= w.length; i++) {
    if (kw.every((k, j) => w[i + j] === k)) return true;
  }
  return false;
}

/**
 * Identificador comparable de una publicación a partir de su link. Instagram: el
 * shortcode (/p/ABC/, /reel/ABC/, /reels/ABC/, /tv/ABC/ son el mismo post). Resto: host +
 * path sin query, barra final ni "www.".
 */
export function postKey(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
  if (host.endsWith('instagram.com')) {
    const m = u.pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    if (m) return `ig:${m[1]}`;
  }
  return `${host}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
}

/**
 * Primera regla activa que aplica al comentario, en orden de creación. Una regla con
 * publicación solo aplica a esa: si el webhook no trae el link del post, no aplica.
 */
export function pickRule(
  rules: CommentRule[],
  comment: { text: string; permalink: string | null },
): CommentRule | null {
  const commentPost = postKey(comment.permalink);
  for (const r of rules) {
    if (!r.enabled || !matchesKeyword(comment.text, r.keyword)) continue;
    const rulePost = postKey(r.post_url);
    if (rulePost && rulePost !== commentPost) continue;
    return r;
  }
  return null;
}

/** Link público y permanente al archivo de la campaña. */
export function fileLink(dashboardUrl: string, token: string): string {
  return `${dashboardUrl.replace(/\/$/, '')}/f/${token}`;
}

/** Mensaje privado final: el texto del cliente y, si hay archivo, su link. */
export function buildPrivateMessage(rule: CommentRule, dashboardUrl: string | null): string {
  const text = rule.private_message.trim();
  if (!rule.file_token || !dashboardUrl) return text;
  return `${text}\n\n📎 ${rule.file_name ?? 'Archivo'}: ${fileLink(dashboardUrl, rule.file_token)}`;
}

/** Respuesta pública de la campaña con {usuario} reemplazado (o sin él si no hay usuario). */
export function buildPublicReply(template: string, username: string | null): string {
  const user = username ? `@${username.replace(/^@/, '')}` : '';
  return template
    .replace(/\{usuario\}/gi, user)
    .replace(/\s+([!?.,])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
