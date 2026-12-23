import type { Env, HubContext } from '../env';
import { recordEvent } from './events';
import { normalizeContact } from './ledger';
import { getSetting } from './settings';
import { ownerView } from './visibility';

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

export const connectorEnabled = async (ctx: HubContext, name: string): Promise<boolean> => (await getSetting(ctx, `connector.${name}`)) === true;

/**
 * The enabled connectors for an item, with what they may be told. Connectors belong to
 * the hub owner, so a teammate's item reaches one only if the owner may see it.
 */
async function reach(ctx: HubContext, hook: 'lookup' | 'writeBack', target: string, topic?: string | null) {
  if (!ctx.events) return null;
  const wanted: Connector[] = [];
  for (const c of connectors) if (c[hook] && c.matches(target) && (await connectorEnabled(ctx, c.name))) wanted.push(c);
  if (!wanted.length) return null;
  const view = await ownerView(ctx, ctx.caller.user, target, topic);
  return view.visible ? { wanted, topic: view.topic } : null;
}

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: number | null = null;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), CONNECTOR_TIMEOUT_MS)))]);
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

async function failed(ctx: HubContext, c: Connector, outcome: string, target: string, topic: string | null, error: unknown): Promise<void> {
  console.warn(JSON.stringify({ level: 'warn', msg: 'connector failed', connector: c.name, outcome, error: String(error) }));
  await recordEvent(ctx, { kind: 'connector', outcome, subject: target, topic, payload: { connector: c.name, error: String(error).slice(0, 200) } });
}

/** Never throws: an outside system must not stop work on the hub. */
export async function lookupBeforeClaim(ctx: HubContext, input: Item): Promise<string[]> {
  if (!connectors.length) return [];
  try {
    const to = await reach(ctx, 'lookup', input.target, input.topic);
    if (!to) return [];
    const notes = await Promise.all(
      to.wanted.map(async (c) => {
        try {
          const note = await within(c.lookup!(itemFor(ctx, input, to.topic), ctx.env));
          return note ? `${c.label}: ${note.slice(0, 300)}` : null;
        } catch (e) {
          await failed(ctx, c, 'lookup_failed', input.target, to.topic, e);
          return null;
        }
      }),
    );
    return notes.filter((n): n is string => n !== null);
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'connector lookup skipped', error: String(e) }));
    return [];
  }
}

/** Runs after the response; call it only for a done that was newly recorded. */
export function writeBackAfterDone(ctx: HubContext, input: Item): void {
  if (!connectors.length) return;
  ctx.waitUntil(
    (async () => {
      const to = await reach(ctx, 'writeBack', input.target, input.topic);
      for (const c of to?.wanted ?? []) {
        try {
          const ref = await within(c.writeBack!(itemFor(ctx, input, to!.topic), ctx.env));
          await recordEvent(ctx, { kind: 'connector', outcome: 'written', subject: input.target, topic: to!.topic, payload: { connector: c.name, ref } });
        } catch (e) {
          await failed(ctx, c, 'write_failed', input.target, to!.topic, e);
        }
      }
    })(),
  );
}
