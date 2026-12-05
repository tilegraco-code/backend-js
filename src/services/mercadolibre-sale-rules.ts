/**
 * Qué mensaje lleva el aviso de venta de una orden: la regla de la publicación si
 * tiene una, si no la plantilla default. Puro (sin DB ni red) para poder testearlo.
 */
import type { MercadolibreOrderItem } from '../types/mercadolibre';

export type MercadolibreSaleRule = {
  item_id: string;
  item_title?: string | null;
  action: 'template' | 'skip';
  template?: string | null;
};

export type SaleDecision =
  | { kind: 'send'; template: string; itemTitle: string | null; source: 'rule' | 'default'; itemId?: string }
  | { kind: 'skip'; reason: 'rule_skip' | 'no_template'; itemId?: string };

/** El jsonb puede venir de cualquier lado: descartamos lo que no tenga forma de regla. */
export function parseSaleRules(raw: unknown): MercadolibreSaleRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): MercadolibreSaleRule[] => {
    if (!r || typeof r !== 'object') return [];
    const { item_id, item_title, action, template } = r as Record<string, unknown>;
    if (typeof item_id !== 'string' || !item_id.trim()) return [];
    if (action === 'skip') {
      return [{ item_id: item_id.trim().toUpperCase(), item_title: typeof item_title === 'string' ? item_title : null, action }];
    }
    if (action === 'template' && typeof template === 'string' && template.trim()) {
      return [
        {
          item_id: item_id.trim().toUpperCase(),
          item_title: typeof item_title === 'string' ? item_title : null,
          action,
          template: template.trim(),
        },
      ];
    }
    return [];
  });
}

/**
 * Recorre los items de la orden en orden y gana el primero que tenga regla. Una orden
 * de ML trae casi siempre un solo item (los carritos son varias órdenes en un pack),
 * así que el "primero" rara vez decide algo.
 *
 * Sin regla para ningún item → default; sin default → no se manda.
 */
export function pickSaleMessage(
  items: MercadolibreOrderItem[] | undefined,
  rules: MercadolibreSaleRule[],
  defaultTemplate: string | null,
): SaleDecision {
  const byItem = new Map(rules.map((r) => [r.item_id, r]));

  for (const oi of items ?? []) {
    const id = oi.item?.id?.toUpperCase();
    const rule = id ? byItem.get(id) : undefined;
    if (!rule) continue;
    if (rule.action === 'skip') return { kind: 'skip', reason: 'rule_skip', itemId: rule.item_id };
    return {
      kind: 'send',
      template: rule.template!,
      itemTitle: oi.item?.title ?? null,
      source: 'rule',
      itemId: rule.item_id,
    };
  }

  const fallback = defaultTemplate?.trim();
  if (!fallback) return { kind: 'skip', reason: 'no_template' };
  return { kind: 'send', template: fallback, itemTitle: items?.[0]?.item?.title ?? null, source: 'default' };
}
