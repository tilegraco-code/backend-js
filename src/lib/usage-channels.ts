// Canales de agentuse.channel: nombre y color fijo. COPIA de
// dashboard-tilegra/lib/usageChannels.ts: los dos tienen que coincidir para que el
// reporte semanal pinte cada canal igual que los gráficos de uso del dashboard.
//
// El color sigue al canal, nunca a su posición. Son los 8 de la paleta categórica
// validada (CVD y visión normal) en su orden, que también es el orden de apilado;
// las pruebas del editor van en gris neutro, al final.

type ChannelDef = { key: string; label: string; color: string };

const CHANNELS: ChannelDef[] = [
  { key: 'whatsapp', label: 'WhatsApp', color: '#257de0' },
  { key: 'web', label: 'Web', color: '#f47230' },
  { key: 'instagram', label: 'Instagram', color: '#00b894' },
  { key: 'mercadolibre', label: 'MercadoLibre', color: '#f2a600' },
  { key: 'instagram_comment', label: 'Instagram · comentarios', color: '#ee7fac' },
  { key: 'messenger', label: 'Messenger', color: '#008a17' },
  { key: 'mercadolibre_questions', label: 'MercadoLibre · preguntas', color: '#6a4ce2' },
  { key: 'tiktok', label: 'TikTok', color: '#ec4647' },
];
const TEST: ChannelDef = { key: 'test', label: 'Pruebas', color: '#a3a3a3' };
const OTHER_COLOR = '#737373';

const BY_KEY = new Map([...CHANNELS, TEST].map((c) => [c.key, c]));
const ORDER = new Map([...CHANNELS, TEST].map((c, i) => [c.key, i]));

export function channelLabel(channel: string | null | undefined): string {
  const key = channel || 'other';
  if (key === 'other') return 'Sin canal';
  return BY_KEY.get(key)?.label ?? key;
}

export function channelColor(channel: string | null | undefined): string {
  return BY_KEY.get(channel || 'other')?.color ?? OTHER_COLOR;
}

/** Orden de apilado: el de la paleta; canales desconocidos al final. */
export function compareChannels(a: string, b: string): number {
  return (ORDER.get(a) ?? 99) - (ORDER.get(b) ?? 99) || a.localeCompare(b);
}
