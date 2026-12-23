import type { Env, HubContext } from '../env';
import { recordEvent, recordEvents, type NewEvent } from './events';
import { intentKey, normalizeContact } from './ledger';
import { getSetting } from './settings';
import { ownerView, ownerViews } from './visibility';

/**
 * A link to an outside system (Phase 4: a CRM). See docs/CONNECTORS.md.
 * Add one by putting it in `connectors`; it stays off until the owner turns it on.
 */
export interface ConnectorItem {
  target: string;
  step?: string;
  topic: string | null;
  note: string | null;
  receipt: string | null;
  /** The email of the person being contacted, lowercase, when known. */
  contact: string | null;
  /** Who is doing it. */
  person: string;
  agent: string;
}

export interface Connector {
  /** Lowercase slug; `connector.<name>` in team_settings turns it on. */
  name: string;
  label: string;
  /** Which items concern it, e.g. target.startsWith('email:'). */
  matches(target: string): boolean;
  /** Before a claim. Advice for the agent, or null. It never blocks the claim. */
  lookup?(item: ConnectorItem, env: Env): Promise<string | null>;
  /** After a new done. Returns the record's reference there, or null. Not retried. */
  writeBack?(item: ConnectorItem, env: Env): Promise<string | null>;
}

export const connectors: Connector[] = [];

export const CONNECTOR_TIMEOUT_MS = 3000;

/**
 * All that is kept of a failure. What an outside system answers can hold tokens or
 * people's details, so none of it is stored or logged.
 */
export type ConnectorErrorCode = 'auth' | 'timeout' | 'limit' | 'error';

export function errorCode(e: unknown): ConnectorErrorCode {
  const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown };
  if (code === 'auth' || code === 'timeout' || code === 'limit') return code;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error';
}

export const connectorEnabled = async (ctx: HubContext, name: string): Promise<boolean> => (await getSetting(ctx, `connector.${name}`)) === true;

/** The connectors with this hook that the owner has turned on, for any of the targets. One query. */
async function switchedOn(ctx: HubContext, hook: 'lookup' | 'writeBack', targets: string[]): Promise<Connector[]> {
  if (!ctx.events) return [];
  const able = connectors.filter((c) => c[hook] && targets.some((t) => c.matches(t)));
  if (!able.length) return [];
  const { results } = await ctx.env.DB.prepare(`SELECT key FROM team_settings WHERE key IN (SELECT value FROM json_each(?1)) AND value = 'true'`)
    .bind(JSON.stringify(able.map((c) => `connector.${c.name}`)))
    .all<{ key: string }>();
  const on = new Set(results.map((r) => r.key));
  return able.filter((c) => on.has(`connector.${c.name}`));
}

/** An item logged without its contact still has it on its ledger row. One query for all of them. */
async function withContacts(ctx: HubContext, items: Item[]): Promise<Item[]> {
  const keys = items.filter((i) => !i.contact).map((i) => intentKey(i.target, i.step));
  if (!keys.length) return items;
  const { results } = await ctx.env.DB.prepare(`SELECT intent_key, contact FROM ledger WHERE contact IS NOT NULL AND intent_key IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(keys))
    .all<{ intent_key: string; contact: string }>();
  const known = new Map(results.map((r) => [r.intent_key, r.contact]));
  return items.map((i) => ({ ...i, contact: i.contact || known.get(intentKey(i.target, i.step)) }));
}

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: number | null = null;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new DOMException('timed out', 'TimeoutError')), CONNECTOR_TIMEOUT_MS)))]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

type Item = { target: string; step?: string | null; topic?: string | null; note?: string | null; receipt?: string | null; contact?: string | null };

const itemFor = (ctx: HubContext, i: Item, topic: string | null): ConnectorItem => ({
  target: i.target,
  ...(i.step ? { step: i.step } : {}),
  topic,
  note: i.note ?? null,
  receipt: i.receipt ?? null,
  contact: normalizeContact(i.contact),
  person: ctx.caller.user,
  agent: ctx.caller.agent,
});

const failure = (c: Connector, outcome: string, target: string, topic: string | null, error: unknown): NewEvent => {
  const code = errorCode(error);
  console.warn(JSON.stringify({ level: 'warn', msg: 'connector failed', connector: c.name, outcome, code }));
  return { kind: 'connector', outcome, subject: target, topic, payload: { connector: c.name, code } };
};

/**
 * Never throws: an outside system must not stop work on the hub. Connectors belong to
 * the hub owner, so a teammate's item reaches one only if the owner may see it.
 */
export async function lookupBeforeClaim(ctx: HubContext, input: Item): Promise<string[]> {
  if (!connectors.length) return [];
  try {
    const wanted = (await switchedOn(ctx, 'lookup', [input.target])).filter((c) => c.matches(input.target));
    if (!wanted.length) return [];
    const view = await ownerView(ctx, ctx.caller.user, input.target, input.topic);
    if (!view.visible) return [];
    const notes = await Promise.all(
      wanted.map(async (c) => {
        try {
          const note = await within(c.lookup!(itemFor(ctx, input, view.topic), ctx.env));
          return note ? `${c.label}: ${note.slice(0, 300)}` : null;
        } catch (e) {
          await recordEvent(ctx, failure(c, 'lookup_failed', input.target, view.topic, e));
          return null;
        }
      }),
    );
    return notes.filter((n): n is string => n !== null);
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'connector lookup skipped', code: errorCode(e) }));
    return [];
  }
}

/**
 * Runs after the response; call it once per request, with the dones that were newly
 * recorded. The hub's own part is a fixed number of queries however many items there
 * are (D1 allows 50 per request on the free plan).
 */
export function writeBackAfterDone(ctx: HubContext, inputs: Item[]): void {
  if (!connectors.length || !inputs.length) return;
  ctx.waitUntil(
    (async () => {
      const on = await switchedOn(ctx, 'writeBack', inputs.map((i) => i.target));
      const handled = inputs.filter((i) => on.some((c) => c.matches(i.target)));
      if (!handled.length) return;
      const items = await withContacts(ctx, handled);
      const views = await ownerViews(ctx, items.map((i) => ({ person: ctx.caller.user, target: i.target, topic: i.topic })));
      const events: NewEvent[] = [];
      for (const [n, input] of items.entries()) {
        const view = views[n]!;
        if (!view.visible) continue;
        for (const c of on.filter((x) => x.matches(input.target))) {
          try {
            const ref = await within(c.writeBack!(itemFor(ctx, input, view.topic), ctx.env));
            events.push({ kind: 'connector', outcome: 'written', subject: input.target, topic: view.topic, payload: { connector: c.name, ref } });
          } catch (e) {
            events.push(failure(c, 'write_failed', input.target, view.topic, e));
          }
        }
      }
      await recordEvents(ctx, events);
    })(),
  );
}
