// Búsqueda de texto tolerante para catálogos (TiendaNube, WooCommerce): sin acentos,
// tolerante a plurales, y todas las palabras de la query tienen que aparecer
// (searchByQuery cae a coincidencias parciales si nada las tiene todas).

// Normaliza para buscar: minúsculas + sin acentos.
export function normalizeText(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

// Variantes de un token para tolerar plurales (es/s) en ambos sentidos.
function tokenVariants(tok: string): string[] {
  const v = [tok];
  if (tok.endsWith('es') && tok.length > 4) v.push(tok.slice(0, -2));
  if (tok.endsWith('s') && tok.length > 3) v.push(tok.slice(0, -1));
  return v;
}

// Conectores: "tazas de café" tiene que encontrar "Taza Café Espresso".
const STOPWORDS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'unos', 'unas', 'en', 'con', 'para', 'por', 'al']);

// Filtro por tokens: sin acentos, tolerante a plural. Matchea si TODAS las
// palabras de la query (sin contar conectores) aparecen (alguna de sus variantes) en el texto del item.
export function filterByQuery<T>(items: T[], query?: string): T[] {
  const tokens = queryTokens(query);
  if (!tokens) return items;
  return items.filter((it) => matchCount(it, tokens) === tokens.length);
}

// Palabras de la query que cuentan (sin conectores), o null si no hay nada que buscar.
function queryTokens(query?: string): string[] | null {
  if (!query || !query.trim()) return null;
  const words = normalizeText(query)
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (words.length === 0) return null;
  const meaningful = words.filter((t) => !STOPWORDS.has(t));
  return meaningful.length ? meaningful : words;
}

// Cuántas palabras de la query aparecen (alguna de sus variantes) en el item.
function matchCount(item: unknown, tokens: string[]): number {
  const text = normalizeText(JSON.stringify(item));
  return tokens.filter((tok) => tokenVariants(tok).some((v) => text.includes(v))).length;
}

/**
 * Búsqueda de catálogo con plan B: primero exige todas las palabras (como filterByQuery);
 * si nada las tiene todas, devuelve los items que coinciden con MÁS palabras y marca
 * `partial`. "masajeadores eléctricos o de madera" no lo tiene ningún producto entero,
 * pero los de madera (y los eléctricos) sí tienen que aparecer.
 * Para filtrar de a un item (MercadoLibre) usar filterByQuery: acá el plan B depende del conjunto.
 */
export function searchByQuery<T>(items: T[], query?: string): { items: T[]; partial: boolean } {
  const tokens = queryTokens(query);
  if (!tokens) return { items, partial: false };
  const counts = items.map((it) => matchCount(it, tokens));
  const full = items.filter((_, i) => counts[i] === tokens.length);
  if (full.length || tokens.length < 2) return { items: full, partial: false };
  const best = Math.max(0, ...counts);
  if (best === 0) return { items: [], partial: false };
  return { items: items.filter((_, i) => counts[i] === best), partial: true };
}

// Aviso para el agente cuando searchByQuery devolvió coincidencias parciales.
export const PARTIAL_MATCH_NOTE =
  'Ningún producto tiene todas las palabras buscadas; estos coinciden con parte de la búsqueda. Ofrecé los que sirvan y aclarale al cliente cuáles son.';
