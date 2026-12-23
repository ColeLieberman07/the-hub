import type { HubContext } from '../env';

/**
 * The one shape the audit, the dashboard feed and the weekly summary read.
 * `kind` and `outcome` are open sets: a new one needs no migration and no reader change.
 * Actions and facts are mirrored in by database triggers (migration 0010); everything
 * else is written with `recordEvent`.
 */
export const SCHEMA_VERSION = 1;

export interface EventRow {
  id: number;
  schema_version: number;
  kind: string;
  at: number;
  person: string;
  agent: string;
  subject: string | null;
  topic: string | null;
  outcome: string;
  /** JSON object. */
  payload: string;
  /** The mirrored row (an actions id or memory id), if a trigger wrote this. */
  source_id: string | null;
}

export interface NewEvent {
  kind: string;
  outcome: string;
  subject?: string | null;
  topic?: string | null;
  payload?: Record<string, unknown>;
}

export const EVENT_COLUMNS = 'id, schema_version, kind, at, person, agent, subject, topic, outcome, payload, source_id';

/**
 * FROM source in envelope shape. Before migration 0010 only item events exist, projected
 * from `actions`, so readers have one code path.
 */
export function eventsFrom(ctx: HubContext): string {
  if (ctx.events) return 'events';
  return `(SELECT id, ${SCHEMA_VERSION} AS schema_version, 'item' AS kind, created_at AS at, ${ctx.team ? 'user_id' : `'owner'`} AS person,
      agent, target AS subject, topic, status AS outcome,
      json_object('note', note, 'url', url, 'step', step, 'receipt', receipt, 'block_reason', block_reason,
                  'blocked_by', blocked_by_agent, 'expires_at', claim_expires_at) AS payload, CAST(id AS TEXT) AS source_id
    FROM actions)`;
}

/** What an event needs to know about who did it. */
export type EventActor = Pick<HubContext, 'env' | 'now' | 'events'> & { caller: Pick<HubContext['caller'], 'user' | 'agent'> };

/**
 * For changes that no trigger mirrors. Call it after the change has committed: a
 * failure is logged and never undoes or fails what already happened. No-op before 0010.
 */
export async function recordEvent(ctx: EventActor, e: NewEvent): Promise<void> {
  await recordEvents(ctx, [e]);
}

/** The statement for one event, to put in a batch with the change it records. */
export function eventStatement(ctx: EventActor, e: NewEvent): D1PreparedStatement {
  return ctx.env.DB.prepare(
    `INSERT INTO events (schema_version, kind, at, person, agent, subject, topic, outcome, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).bind(SCHEMA_VERSION, e.kind, ctx.now, ctx.caller.user, ctx.caller.agent, e.subject ?? null, e.topic ?? null, e.outcome, JSON.stringify(e.payload ?? {}));
}

/** Several events in one query. */
export async function recordEvents(ctx: EventActor, events: NewEvent[]): Promise<void> {
  if (!ctx.events || !events.length) return;
  try {
    await ctx.env.DB.batch(events.map((e) => eventStatement(ctx, e)));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'event not recorded', kind: events[0]!.kind, outcome: events[0]!.outcome, error: String(err) }));
  }
}
