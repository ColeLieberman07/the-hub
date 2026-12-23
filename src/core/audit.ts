import type { HubContext } from '../env';
import { EVENT_COLUMNS, eventsFrom, type EventRow } from './events';
import { kindMeta } from './kinds';
import { agentName, storedAgent } from './team';
import { iso } from './util';
import { redactEvent, seenEnvelope } from './visibility';

/** The one reader of the event envelope: audit, export, the dashboard feed and the weekly summary. */

export interface AuditFilter {
  person?: string;
  agent?: string;
  topic?: string;
  /** The event's outcome: 'done', 'refused', 'stored', ... */
  status?: string;
  /** Epoch ms, from inclusive, to exclusive. */
  from?: number;
  to?: number;
  /** Keyset cursor: only events with a smaller id. */
  before?: number;
  limit: number;
  /** The dashboard feed: nothing redacted, no administration. */
  feed?: boolean;
}

export interface AuditEntry {
  id: number;
  schema_version: number;
  at: string;
  kind: string;
  label: string;
  category: string;
  person: string;
  agent: string;
  subject: string | null;
  topic: string | null;
  outcome: string;
  detail: string | null;
  receipt: string | null;
  payload: Record<string, unknown>;
  /** A teammate's private event: only that they did something, and when. */
  redacted: boolean;
  /** The action or memory it mirrors, when there is one. */
  source_id: string | null;
}

function parse(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toEntry(ctx: HubContext, row: EventRow, redacted: boolean): AuditEntry {
  const e = redacted ? redactEvent(row) : row;
  const meta = kindMeta(e.kind);
  const payload = parse(e.payload);
  // Another person's agent, named as this caller knows it.
  if (typeof payload.blocked_by === 'string') payload.blocked_by = agentName(ctx, payload.blocked_by);
  return {
    id: e.id,
    schema_version: e.schema_version,
    at: iso(e.at)!,
    kind: e.kind,
    label: meta.label,
    category: meta.category,
    person: e.person,
    agent: e.agent ? agentName(ctx, e.agent) : '',
    subject: e.subject,
    topic: e.topic,
    outcome: e.outcome,
    detail: meta.detail?.(payload) ?? null,
    receipt: meta.receipt?.(payload) ?? null,
    payload,
    redacted,
    source_id: e.source_id,
  };
}

/**
 * Newest first. Members get only what they may read in full. The owner also gets the
 * rest, redacted, so the log is complete; a filter on what was done (agent, topic,
 * status) leaves those out, because matching them would give their content away.
 */
export async function listEntries(ctx: HubContext, f: AuditFilter): Promise<{ entries: AuditEntry[]; next_before: number | null }> {
  const params: unknown[] = [];
  const p = (v: unknown) => `?${params.push(v)}`;
  const visible = ctx.team ? seenEnvelope('e', p(ctx.caller.user)) : '1';
  const where: string[] = [];
  const content = f.agent !== undefined || f.topic !== undefined || f.status !== undefined;
  if (ctx.team && (f.feed || content || !ctx.caller.owner)) where.push(visible);
  if (f.feed) where.push(`e.kind NOT IN ('team', 'agent', 'settings', 'data')`);
  if (f.person !== undefined) where.push(ctx.team ? `e.person = ${p(f.person)}` : `${p(f.person)} = 'owner'`);
  if (f.agent !== undefined) where.push(`e.agent = ${p(storedAgent(ctx, f.agent))}`);
  if (f.topic !== undefined) where.push(`e.topic = ${p(f.topic)}`);
  if (f.status !== undefined) where.push(`e.outcome = ${p(f.status)}`);
  if (f.from !== undefined) where.push(`e.at >= ${p(f.from)}`);
  if (f.to !== undefined) where.push(`e.at < ${p(f.to)}`);
  if (f.before !== undefined) where.push(`e.id < ${p(f.before)}`);
  // D1 wants every bound value used: without a team nothing refers to the viewer.
  const sql = `SELECT ${EVENT_COLUMNS}, ${visible} AS visible FROM ${eventsFrom(ctx)} e
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.id DESC LIMIT ${p(f.limit + 1)}`;
  const { results } = await ctx.env.DB.prepare(sql).bind(...params).all<EventRow & { visible: number }>();
  const page = results.slice(0, f.limit);
  return {
    entries: page.map((r) => toEntry(ctx, r, r.visible !== 1)),
    next_before: results.length > f.limit ? page[page.length - 1]!.id : null,
  };
}
