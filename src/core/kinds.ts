import { toolList, type ToolAudit } from '../tools/registry';

/**
 * How an event kind is shown. Kinds that come from tools are described by the tool
 * registry; these are the rest. An unknown kind still shows, under its own name.
 */
type KindMeta = Pick<ToolAudit, 'label' | 'category' | 'detail' | 'receipt'>;

const HUB_KINDS: Record<string, KindMeta> = {
  share: { label: 'Topic sharing', category: 'team' },
  team: { label: 'Team', category: 'admin' },
  agent: { label: 'Agent key', category: 'admin' },
  settings: { label: 'Settings', category: 'admin' },
  connector: { label: 'Connector', category: 'work', detail: (p) => [p.connector, p.code ?? p.ref ?? p.record].filter(Boolean).join(': ') || null },
  data: { label: 'Data removed', category: 'admin' },
  private: { label: 'Private activity', category: 'other' },
};

export function kindMeta(kind: string): KindMeta {
  return toolList.find((t) => t.audit.kind === kind)?.audit ?? HUB_KINDS[kind] ?? { label: kind, category: 'other' };
}
