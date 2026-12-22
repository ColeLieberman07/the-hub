import type { HubContext } from '../env';

/**
 * Who may see what. Everything a person's agents record is private to that
 * person until they share the topic; then the whole team sees their work in
 * it. Blocking duplicates ignores this: it covers the whole team, and a
 * private item only gives away who and when.
 *
 * The owner's agents keep their plain name ('claude'); a teammate's agent is
 * recorded as '<person>/<agent>' ('sam/claude'), so equal names never collide.
 *
 * The SQL helpers take SQL expressions. They need migration 0009; callers
 * check ctx.team first.
 */

export const OWNER = 'owner';

/** The migration's last statement creates this trigger, so it stands for all of 0009. */
export const TEAM_SCHEMA = `EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'actions_person_ai')`;
export async function hasTeamSchema(db: D1Database): Promise<boolean> {
  return (await db.prepare(`SELECT ${TEAM_SCHEMA} AS team`).first<number>('team')) === 1;
}

const shares = (person: string, topic: string) => `EXISTS (SELECT 1 FROM topic_shares ts WHERE ts.user_id = ${person} AND ts.topic = ${topic})`;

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
export const seen = (row: string, me: string) => `(${personOf(row)} = ${me} OR ${shares(personOf(row), topicOf(personOf(row), `${row}.target`))})`;

/** May `me` see this memories or person_items row? */
export const seenByTopic = (row: string, me: string) => `(${row}.user_id = ${me} OR ${shares(`${row}.user_id`, `${row}.topic`)})`;

/** May `me` see this event? Both the event's topic and the one the item has moved to since must be shared. */
export const seenEvent = (row: string, me: string) =>
  `(${row}.user_id = ${me} OR (${shares(`${row}.user_id`, `${row}.topic`)} AND NOT EXISTS (
     SELECT 1 FROM person_items pe WHERE pe.user_id = ${row}.user_id AND pe.target = ${row}.target AND (pe.topic IS NULL OR NOT ${shares('pe.user_id', 'pe.topic')}))))`;

/** An agent as the caller knows it: their own without prefix, everyone else's with one. */
export function agentName(ctx: HubContext, stored: string): string;
export function agentName(ctx: HubContext, stored: string | null): string | null;
export function agentName(ctx: HubContext, stored: string | null): string | null {
  const me = ctx.caller.user;
  if (stored === null || me === OWNER) return stored;
  if (stored.startsWith(`${me}/`)) return stored.slice(me.length + 1);
  return stored.includes('/') ? stored : `${OWNER}/${stored}`;
}

/** The reverse of agentName, for filters. */
export function storedAgent(ctx: HubContext, name: string): string {
  const me = ctx.caller.user;
  if (name.startsWith(`${OWNER}/`)) return name.slice(OWNER.length + 1);
  return me === OWNER || name.includes('/') ? name : `${me}/${name}`;
}
