/** A CRM adapter as a hub connector: warn before a claim, queue a write after a done. */
import { errorCode, type Connector, type ConnectorItem } from '../core/connectors';
import { eventStatement, recordEvent } from '../core/events';
import type { HubContext } from '../env';
import { drain, DRAIN_NOW, queueWrites } from './queue';
import { advise, type Advice } from './recency';
import { crmSettings, crmState, LOOKUP_USAGE_LIMIT, mayCall, noteCall } from './store';
import type { CrmAdapter, CrmCall } from './types';

/** Actions that contact a person. */
const VERBS = /^(email|call|message|contact):/;
/** Inside the hub's 3 seconds, so this file records the failure itself. */
const LOOKUP_TIMEOUT_MS = 2800;

export function crmConnector(adapter: CrmAdapter): Connector & { adapter: CrmAdapter } {
  const event = (item: ConnectorItem, outcome: string, more: Record<string, unknown> = {}) => ({
    kind: 'connector',
    outcome,
    subject: item.target,
    topic: item.topic,
    payload: { connector: adapter.name, ...more },
  });
  const notChecked = (why?: string): Advice => ({ note: `${adapter.label} not checked${why ? `: ${why}` : ''}.` });

  return {
    name: adapter.name,
    label: adapter.label,
    ownPanel: true,
    adapter,
    available: (ctx) => ctx.crm,
    matches: (target) => VERBS.test(target),
    privateNote: notChecked('private item').note,
    failureNote: notChecked().note,

    async lookup(item: ConnectorItem, ctx: HubContext): Promise<Advice | null> {
      if (!item.contact) return null;
      const { env, now } = ctx;
      const [settings, state] = await Promise.all([crmSettings(env, adapter.name), crmState(env, adapter.name)]);
      if (!adapter.configured(env) || !mayCall(state, now, LOOKUP_USAGE_LIMIT)) {
        await recordEvent(ctx, event(item, 'lookup_skipped', { code: adapter.configured(env) ? 'limit' : 'auth' }));
        return notChecked();
      }
      const call: CrmCall = { env, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) };
      try {
        const records = await adapter.find(call, item.contact);
        await env.DB.batch([
          noteCall(env, adapter.name, now, true, call.usage),
          eventStatement(ctx, event(item, records.length ? 'lookup_found' : 'lookup_none', records.length ? { record: records[0]!.id } : {})),
        ]);
        return advise(adapter, records, now, settings.recentDays, ctx.caller.owner);
      } catch (e) {
        const code = errorCode(e);
        console.warn(JSON.stringify({ level: 'warn', msg: 'connector lookup failed', connector: adapter.name, code }));
        await env.DB.batch([noteCall(env, adapter.name, now, false, call.usage), eventStatement(ctx, event(item, 'lookup_failed', { code }))]);
        return notChecked();
      }
    },

    async queueWrites(items: ConnectorItem[], ctx: HubContext): Promise<void> {
      const ready = await queueWrites(ctx.env, adapter, ctx.now, items);
      await drain(ctx.env, adapter, ctx.team, { ids: ready.slice(0, DRAIN_NOW), limit: DRAIN_NOW });
    },
  };
}
