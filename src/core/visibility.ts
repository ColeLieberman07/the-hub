import type { HubContext } from '../env';
import type { ClaimRow, ItemRow, ItemView } from './actions';
import type { EventRow } from './events';
import { OWNER } from './team';

/**
 * Who may see what, and what is left of a record they may not. This is the only
 * copy of these rules: search, recall, briefing, the dashboard, audit, export and
 * the weekly summary all use it (test/visibility.ts fails if another appears).
 *
 * Everything a person's agents record is private to that person until they share
 * the topic; then the whole team sees their work in it. Blocking duplicates
 * ignores this: it covers the whole team, and a private item only gives away who
 * and when. The owner has no view into a teammate's private work.
 *
 * The SQL helpers take SQL expressions. They need migration 0009.
 */

const shares = (person: string, topic: string) => `EXISTS (SELECT 1 FROM topic_shares ts WHERE ts.user_id = ${person} AND ts.topic = ${topic})`;

/**
 * May `me` see a record of `person` filed under `topic`? With `item`, the topic that
 * person has moved the item to since must be shared too.
 */
function visibleRecord(me: string, { person, topic, item }: { person: string; topic: string; item?: string }): string {
  const still = item
    ? ` AND NOT EXISTS (
     SELECT 1 FROM person_items pe WHERE pe.user_id = ${person} AND pe.target = ${item} AND (pe.topic IS NULL OR NOT ${shares('pe.user_id', 'pe.topic')}))`
    : '';
  return `(${person} = ${me} OR (${shares(person, topic)}${still}))`;
}

/**
 * Whose a claims or ledger row is. The agent name decides: the previous Worker
 * version can take over a teammate's row without knowing about user_id.
 */
export const personOf = (row: string) => `(CASE WHEN ${row}.holder_agent IS NULL OR instr(${row}.holder_agent, '/') > 0 THEN ${row}.user_id ELSE '${OWNER}' END)`;

/** The topic one person uses for an item (an item touched only through steps has it in the events). */
export const topicOf = (person: string, target: string) =>
  `COALESCE((SELECT pt.topic FROM person_items pt WHERE pt.user_id = ${person} AND pt.target = ${target}),
            (SELECT et.topic FROM actions et WHERE et.target = ${target} AND et.user_id = ${person} AND et.topic IS NOT NULL ORDER BY et.id DESC LIMIT 1))`;

/** May `me` see the details of this claims or ledger row? */
export const seen = (row: string, me: string) => visibleRecord(me, { person: personOf(row), topic: topicOf(personOf(row), `${row}.target`) });

/** May `me` see this memories or person_items row? */
export const seenByTopic = (row: string, me: string) => visibleRecord(me, { person: `${row}.user_id`, topic: `${row}.topic` });

/** May `me` see this `actions` row? */
export const seenEvent = (row: string, me: string) => visibleRecord(me, { person: `${row}.user_id`, topic: `${row}.topic`, item: `${row}.target` });

/**
 * May `me` see this event envelope in full? Who joined or left the team, and invites,
 * are the owner's business whoever acted. A subject that is no item has no item topic.
 */
export const seenEnvelope = (row: string, me: string) =>
  `((${me} = '${OWNER}' AND ${row}.kind = 'team') OR ${visibleRecord(me, { person: `${row}.person`, topic: `${row}.topic`, item: `${row}.subject` })})`;

/**
 * What the owner gets of an event that isn't theirs to read: that somebody did something,
 * and when. No kind, agent, subject, topic, outcome or payload.
 */
export const redactEvent = (e: Pick<EventRow, 'id' | 'schema_version' | 'at' | 'person'>): EventRow => ({
  id: e.id,
  schema_version: e.schema_version,
  kind: 'private',
  at: e.at,
  person: e.person,
  agent: '',
  subject: null,
  topic: null,
  outcome: '',
  payload: '{}',
  source_id: null,
});

export interface OwnerQuestion {
  /** Whose work it is: not necessarily who is asking (a write can happen long after). */
  person: string;
  target: string;
  topic?: string | null;
}

export interface OwnerAnswer {
  visible: boolean;
  topic: string | null;
}

/**
 * May the hub owner see this person's work on an item, and under which topic is it?
 * Asked before anything about it leaves through something the owner controls.
 * All questions go to the database as one batch.
 */
export async function ownerViews(ctx: Pick<HubContext, 'env' | 'team'>, questions: OwnerQuestion[]): Promise<OwnerAnswer[]> {
  if (!ctx.team || !questions.length) return questions.map((q) => ({ visible: true, topic: q.topic ?? null }));
  const filed = `COALESCE(?3, ${topicOf('?2', '?4')})`;
  const sql = `SELECT ${visibleRecord('?1', { person: '?2', topic: filed, item: '?4' })} AS visible, ${filed} AS topic`;
  const results = await ctx.env.DB.batch<{ visible: number; topic: string | null }>(questions.map((q) => ctx.env.DB.prepare(sql).bind(OWNER, q.person, q.topic ?? null, q.target)));
  return results.map((r) => ({ visible: r.results[0]?.visible === 1, topic: r.results[0]?.topic ?? null }));
}

export async function ownerView(ctx: Pick<HubContext, 'env' | 'team'>, person: string, target: string, topic?: string | null): Promise<OwnerAnswer> {
  return (await ownerViews(ctx, [{ person, target, topic }]))[0]!;
}

type ClaimState = ClaimRow['state'];

/**
 * claims has one row per item for the whole team; this picks what the caller
 * gets to see. Attempts (done, held, or a hold that lapsed without an outcome)
 * concern everyone. Stages are personal: the caller's own first, then a
 * teammate's if shared, else the item looks untouched.
 */
export function viewOf(ctx: HubContext, row: ItemRow | null | undefined): ItemView | null {
  if (!row) return null;
  if (!ctx.team) return { row, note: row.last_note ?? null, mine: true, private: false };
  const mine = row.person === ctx.caller.user;
  if (mine || row.seen === 1) {
    if (mine || row.state === 'done' || row.state === 'claimed' || row.state === 'in_progress' || !row.m_state) return { row, note: row.last_note ?? null, mine, private: false };
  } else if (row.state === 'done' || row.state === 'claimed' || row.state === 'in_progress') {
    return { row: { ...row, topic: null }, note: null, mine: false, private: true };
  }
  if (!row.m_state) return null;
  // The caller's own record, after someone else touched the item. A 'done' that no longer holds was reopened.
  const state: ClaimState = row.m_state === 'done' ? 'reopened' : row.m_state;
  return { row: { ...row, state, holder_agent: row.m_agent ?? null, holder_key: null, topic: row.m_topic ?? null, expires_at: row.m_updated_at!, updated_at: row.m_updated_at! }, note: row.m_note ?? null, mine: true, private: false };
}
