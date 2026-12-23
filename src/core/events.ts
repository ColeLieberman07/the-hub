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
}

export interface NewEvent {
  kind: string;
  outcome: string;
  subject?: string | null;
  topic?: string | null;
  payload?: Record<string, unknown>;
}

export const EVENT_COLUMNS = 'id, schema_version, kind, at, person, agent, subject, topic, outcome, payload';

/**
 * FROM source in envelope shape. Before migration 0010 only item events exist, projected
 * from `actions`, so readers have one code path.
 */
export function eventsFrom(ctx: HubContext): string {
  if (ctx.events) return 'events';
  return `(SELECT id, ${SCHEMA_VERSION} AS schema_version, 'item' AS kind, created_at AS at, ${ctx.team ? 'user_id' : `'owner'`} AS person,
      agent, target AS subject, topic, status AS outcome,
      json_object('note', note, 'url', url, 'step', step, 'receipt', receipt, 'block_reason', block_reason,
                  'blocked_by', blocked_by_agent, 'expires_at', claim_expires_at) AS payload
    FROM actions)`;
}

/** For a batch, so the event commits with what it describes. Empty before migration 0010. */
export function eventStatements(ctx: HubContext, e: NewEvent): D1PreparedStatement[] {
  if (!ctx.events) return [];
  return [
    ctx.env.DB.prepare(
      `INSERT INTO events (schema_version, kind, at, person, agent, subject, topic, outcome, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).bind(SCHEMA_VERSION, e.kind, ctx.now, ctx.caller.user, ctx.caller.agent, e.subject ?? null, e.topic ?? null, e.outcome, JSON.stringify(e.payload ?? {})),
  ];
}

export async function recordEvent(ctx: HubContext, e: NewEvent): Promise<void> {
  const statements = eventStatements(ctx, e);
  if (statements.length) await ctx.env.DB.batch(statements);
}
