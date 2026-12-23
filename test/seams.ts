// One of everything that can be added to the hub, added the way a new one would be:
// by putting it in a list. No file under src/ knows about any of these.
import { connectors } from '../src/core/connectors';
import { exportFormats } from '../src/core/export';
import { summarySections } from '../src/core/summary';
import { toolByName, toolList, type AnyTool } from '../src/tools/registry';
import { z } from 'zod';

export const connectorCalls: Array<{ hook: string; target: string; person: string; receipt: string | null; contact: string | null }> = [];

let added = false;
export function addSeams(): void {
  if (added) return;
  added = true;

  const ping = {
    name: 'ping_supplier',
    title: 'Ping a supplier',
    description: 'Test tool.',
    input: z.object({ supplier: z.string(), topic: z.string().optional(), secret: z.string().optional() }),
    readOnly: false,
    example: { supplier: 'acme' },
    audit: {
      kind: 'supplier_ping',
      label: 'Supplier ping',
      category: 'work',
      records: 'call',
      detail: (p: Record<string, unknown>) => `asked ${p.supplier}`,
      receipt: (p: Record<string, unknown>) => `ticket ${p.ticket}`,
      event: (input: Record<string, unknown>) => ({ outcome: 'sent', subject: `supplier:${input.supplier}`, topic: (input.topic as string) ?? null, payload: { supplier: input.supplier, ticket: 'T-1' } }),
    },
    run: async () => ({ data: {}, text: 'pinged' }),
  } as unknown as AnyTool;
  toolList.push(ping);
  toolByName.set(ping.name, ping);

  const call = (hook: string, i: { target: string; person: string; receipt: string | null; contact: string | null }) =>
    connectorCalls.push({ hook, target: i.target, person: i.person, receipt: i.receipt, contact: i.contact });
  connectors.push({
    name: 'demo',
    label: 'Demo CRM',
    matches: (target) => target.startsWith('email:crm-'),
    async lookup(item) {
      call('lookup', item);
      if (item.target.includes('slow')) await new Promise(() => {});
      if (item.target.includes('broken')) throw new Error('demo CRM is down: token=sk-leak-me ann@example.com');
      if (item.target.includes('expired')) throw Object.assign(new Error('401 body'), { code: 'auth' });
      return 'already a customer';
    },
    async writeBack(item) {
      call('writeBack', item);
      if (item.target.includes('broken')) throw new Error('demo CRM is down');
      return `crm-${item.target.split(':')[2]}`;
    },
  });

  exportFormats.push({ id: 'targets', contentType: 'text/plain', render: (entries) => entries.map((e) => e.subject ?? '').join('\n') });
  summarySections.push({ id: 'suppliers', title: 'Suppliers pinged', build: (events) => events.filter((e) => e.kind === 'supplier_ping').map((e) => ({ label: e.subject! })) });
}
