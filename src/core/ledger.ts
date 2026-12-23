import type { HubContext } from '../env';
import { personOf, seen, topicOf } from './visibility';
import { normalizeTopic, token } from './util';

/**
 * The action ledger: one row per intent, the single gate every claim and every
 * attempt (done, failed, in_progress) passes through.
 *
 * An intent is the normalized target plus an optional step. Two more things
 * make two intents the same: an email to the same contact (and step), and the
 * same link under the same verb. All three are checked by one conditional
 * INSERT inside a D1 batch, which runs as a serialized transaction; UNIQUE
 * indexes on intent_key and contact_key back it up in the schema.
 */

export type LedgerState = 'in_progress' | 'done' | 'failed' | 'released' | 'reopened' | 'expired';

export interface LedgerRow {
  id: number;
  intent_key: string;
  target: string;
  step: string | null;
  contact: string | null;
  contact_key: string | null;
  url_key: string | null;
  state: LedgerState;
  holder_agent: string | null;
  holder_key: string | null;
  token: string;
  attempt: number;
  unverified: number;
  receipt: string | null;
  started_at: number | null;
  expires_at: number | null;
  finished_at: number | null;
  updated_at: number;
  user_id?: string;
  /** 0 = a teammate's private item: only say who and when. */
  seen?: number;
}

/** Agents that report what they saw instead of acting: their repeats are not blocked duplicates. */
const OBSERVERS = new Set(['email']);

/** SQL: a 'refused' event that stopped a duplicate action (as opposed to a repeated log call). */
export const DUPLICATE = `status = 'refused' AND COALESCE(block_reason, 'held') IN ('held', 'done')`;

export const intentKey = (target: string, step?: string | null) => (step ? `${target}#${step}` : target);
export const normalizeContact = (raw?: string | null): string | null => raw?.trim().toLowerCase() || null;

export interface IntentInput {
  target: string;
  step?: string | null;
  contact?: string | null;
  url?: string | null;
  url_key?: string | null;
  topic?: string;
  note?: string;
  receipt?: string | null;
}

export interface Intent {
  /** Prepare a statement that uses any of the shared parameters below. */
  sql(text: string): D1PreparedStatement;
  /** The ledger statements for this database's schema. */
  q: ReturnType<typeof build>;
  token: string;
  key: string;
  contactKey: string | null;
  expires: number | null;
}

/**
 * One parameter list shared by every statement of a write:
 *  ?1 intent key   ?2 contact key  ?3 url key     ?4 target     ?5 'verb:'
 *  ?6 now          ?7 agent        ?8 step        ?9 contact    ?10 token
 *  ?11 new ledger state            ?12 key id     ?13 receipt   ?14 expires
 *  ?15 finished    ?16 is a claim  ?17 event status             ?18 topic
 *  ?19 note        ?20 url         ?21 caller is an observer
 *  ?22 person      ?23 caller is the owner (22 and 23 only with migration 0009)
 */
export function intent(ctx: HubContext, input: IntentInput, write: { state: LedgerState; event: string; expires?: number | null }): Intent {
  const { caller, now, env } = ctx;
  const step = input.step || null;
  const contact = normalizeContact(input.contact);
  const verb = `${input.target.split(':')[0]}:`;
  const tok = token();
  const expires = write.expires ?? null;
  const key = intentKey(input.target, step);
  const contactKey = contact && verb === 'email:' ? `${contact}#${step ?? ''}` : null;
  const params = [
    key,
    contactKey,
    input.url_key ?? null,
    input.target,
    verb,
    now,
    caller.agent,
    step,
    contact,
    tok,
    write.state,
    caller.keyId,
    input.receipt?.trim() || null,
    expires,
    write.state === 'done' || write.state === 'failed' ? now : null,
    write.event === 'claimed' ? 1 : 0,
    write.event,
    input.topic ? normalizeTopic(input.topic) || null : null,
    input.note?.trim() || null,
    input.url ?? null,
    OBSERVERS.has(caller.agent) ? 1 : 0,
    caller.user,
    caller.owner ? 1 : 0,
  ];
  return {
    q: ctx.team ? WITH_TEAM : WITHOUT_TEAM,
    token: tok,
    key,
    contactKey,
    expires,
    sql(text) {
      // D1 wants exactly as many values as the highest ?N in the statement.
      const used = Math.max(0, ...[...text.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
      return env.DB.prepare(text).bind(...params.slice(0, used));
    },
  };
}

/**
 * Every ledger statement, for a database with (`team`) or without migration 0009.
 * With it, rows say whose they are and `seen` tells whether the caller may see the details.
 */
function build(team: boolean) {
  const USER_COL = team ? ', user_id' : '';
  const USER_VAL = team ? ', ?22' : '';
  const USER_SET = team ? ', user_id = excluded.user_id' : '';
  /** The topic given, or the one the caller already uses for this item (never a teammate's). */
  const OWN_TOPIC = team ? topicOf('?22', '?4') : '(SELECT topic FROM claims WHERE target = ?4)';
  const TOPIC = `COALESCE(?18, ${OWN_TOPIC})`;
  /** claims has one topic per item: it follows the person who holds the row, and never passes to someone else. */
  const CLAIM_TOPIC = team ? TOPIC : '?18';
  const CLAIM_TOPIC_SET = `topic = ${team ? `CASE WHEN ${personOf('claims')} = excluded.user_id THEN COALESCE(excluded.topic, claims.topic) ELSE excluded.topic END` : 'COALESCE(excluded.topic, claims.topic)'}${USER_SET}`;
  /** The claims row belongs to someone else: another person's stage (found, dismissed, ...) must not overwrite it. */
  const NOT_MINE = team ? `${personOf('claims')} <> excluded.user_id` : '0';
  /** Dashboard: the owner may act on any item, a teammate only on their own. */
  const mayManage = (row: string) => (team ? `(?23 = 1 OR ${personOf(row)} = ?22)` : '1');
  /** Another person taking over keeps the block on the contact, but not the address itself. */
  const KEEP_CONTACT = team
    ? `CASE WHEN ${personOf('ledger')} = excluded.user_id THEN COALESCE(excluded.contact, ledger.contact) ELSE excluded.contact END`
    : `COALESCE(excluded.contact, ledger.contact)`;
  const SEEN = team ? seen('o', '?22') : '1';
  /** Who blocked it, readable by the caller: the owner's agents have no prefix. */
  const BLOCKER_NAME = team
    ? `CASE WHEN ?22 <> 'owner' AND instr(b.holder_agent, '/') = 0 THEN 'owner/' ELSE '' END || COALESCE(b.holder_agent, 'unknown')`
    : `COALESCE(b.holder_agent, 'unknown')`;

  // ── predicates over a ledger row `o` ────────────────────────────────────────

  const LIVE = `(o.state = 'in_progress' AND o.expires_at > ?6)`;
  /** The contact of this intent: as given, or as recorded on its row. */
  const CONTACT_KEY = `COALESCE(?2, (SELECT s.contact_key FROM ledger s WHERE s.intent_key = ?1))`;
  /**
   * An item already recorded under this link keeps its own name (as in resolve.ts). In a team that
   * covers only the caller's own two items: a teammate's private item can't be pointed out by name,
   * so without this limit recording the link first would be a way around the block.
   */
  const RECORDED = `SELECT 1 FROM actions r WHERE r.target = ?4 AND r.url_key = ?3 AND r.status <> 'refused'`;
  const OWN_NAME = team ? `(${personOf('o')} <> ?22 OR NOT EXISTS (${RECORDED} AND r.user_id = ?22))` : `NOT EXISTS (${RECORDED})`;
  /** A differently named row for the same thing. */
  const SAME_THING = `(o.intent_key <> ?1 AND (
    o.contact_key = ${CONTACT_KEY}
    OR (o.url_key = ?3 AND substr(o.target, 1, length(?5)) = ?5 AND o.step IS ?8 AND ${OWN_NAME})))`;
  /** The same item name was used for a different person: overwriting it would lose the first one. */
  const OTHER_CONTACT = `(o.intent_key = ?1 AND ?2 IS NOT NULL AND o.contact_key <> ?2 AND o.state IN ('in_progress', 'done', 'expired'))`;
  const BLOCKS = `(
    (o.intent_key = ?1 AND (o.state = 'done' OR (${LIVE} AND o.holder_agent <> ?7)))
    OR ${OTHER_CONTACT}
    OR (${SAME_THING} AND (o.state = 'done' OR ${LIVE})))`;
  /** Did this write win? */
  const WON = `EXISTS (SELECT 1 FROM ledger w WHERE w.intent_key = ?1 AND w.token = ?10)`;

  // ── statements ──────────────────────────────────────────────────────────────

  /**
   * Bring the ledger up to date with a claims row written by a Worker version
   * that doesn't know the ledger (between migrating and deploying). Normally a no-op.
   */
  const HEAL = `
  INSERT INTO ledger (intent_key, target, state, holder_agent, holder_key, token, started_at, expires_at, finished_at, updated_at${USER_COL})
  SELECT c.target, c.target, CASE WHEN c.state = 'done' THEN 'done' ELSE 'in_progress' END, c.holder_agent, c.holder_key, c.token,
         c.claimed_at, CASE WHEN c.state = 'done' THEN NULL ELSE c.expires_at END, CASE WHEN c.state = 'done' THEN c.updated_at END, c.updated_at${team ? `, ${personOf('c')}` : ''}
    FROM claims c
   WHERE c.target = ?4 AND ?8 IS NULL AND c.state IN ('done', 'claimed', 'in_progress')
  ON CONFLICT(intent_key) DO UPDATE SET
    state = excluded.state, holder_agent = excluded.holder_agent, holder_key = excluded.holder_key, token = excluded.token,
    contact_key = NULL, started_at = excluded.started_at, expires_at = excluded.expires_at, finished_at = excluded.finished_at, updated_at = excluded.updated_at${USER_SET}
  WHERE (excluded.state = 'done' AND ledger.state <> 'done')
     OR (excluded.expires_at > ?6 AND ledger.state NOT IN ('done', 'in_progress'))`;

  /** This intent's row first, then rows for the same thing under another name. */
  const MATCHING = `SELECT o.*, ${SEEN} AS seen FROM ledger o WHERE o.intent_key = ?1 OR ${SAME_THING} ORDER BY (o.intent_key = ?1) DESC, o.id DESC LIMIT 20`;

  /** What stops this write, if anything. Only meaningful when it did not win. */
  const BLOCKER = `SELECT o.*, ${SEEN} AS seen FROM ledger o WHERE ${BLOCKS} ORDER BY (o.intent_key = ?1) DESC, (o.state = 'done') DESC LIMIT 1`;

  /** Lapsed holds on the same contact give up their place in the unique index. */
  const EXPIRE = `
  UPDATE ledger AS o SET state = 'expired'
   WHERE o.intent_key <> ?1 AND o.contact_key = ${CONTACT_KEY} AND o.state = 'in_progress' AND o.expires_at <= ?6`;

  /** done/failed without a claim: the implicit claim event, written before the ledger row. */
  const AUTO_CLAIM = `
  INSERT INTO actions (target, agent, source_key, status, note, created_at, url, url_key, topic, step${USER_COL})
  SELECT ?4, ?7, ?12, 'claimed', 'auto-claimed by log', ?6, ?20, ?3, ${TOPIC}, ?8${USER_VAL}
   WHERE ?11 IN ('done', 'failed')
     AND NOT EXISTS (SELECT 1 FROM ledger o WHERE ${BLOCKS} OR (o.intent_key = ?1 AND ${LIVE}))`;

  /** The write that decides the winner. */
  const TAKE = `
  INSERT INTO ledger (intent_key, target, step, contact, contact_key, url_key, state, holder_agent, holder_key, token,
                      unverified, receipt, started_at, expires_at, finished_at, updated_at${USER_COL})
  SELECT ?1, ?4, ?8, ?9, ?2, ?3, ?11, ?7, ?12, ?10,
         ?11 = 'in_progress' AND EXISTS (SELECT 1 FROM ledger o WHERE ${SAME_THING} AND (o.state IN ('in_progress', 'expired') OR o.unverified = 1)),
         ?13, ?6, ?14, ?15, ?6${USER_VAL}
   WHERE NOT EXISTS (SELECT 1 FROM ledger o WHERE ${BLOCKS})
  ON CONFLICT(intent_key) DO UPDATE SET
    state = excluded.state, holder_agent = excluded.holder_agent, holder_key = excluded.holder_key, token = excluded.token,
    contact = ${KEEP_CONTACT}, contact_key = COALESCE(excluded.contact_key, ledger.contact_key),
    url_key = COALESCE(excluded.url_key, ledger.url_key), receipt = excluded.receipt,
    attempt = ledger.attempt + (CASE WHEN ledger.state = 'in_progress' AND ledger.expires_at > ?6 THEN 0 ELSE 1 END),
    unverified = CASE
      WHEN excluded.state <> 'in_progress' THEN 0
      WHEN ledger.state = 'expired' OR (ledger.state = 'in_progress' AND (?16 = 1 OR ledger.expires_at <= ?6)) THEN 1
      ELSE MAX(ledger.unverified, excluded.unverified) END,
    started_at = CASE WHEN ledger.state = 'in_progress' AND ledger.expires_at > ?6 THEN ledger.started_at ELSE excluded.started_at END,
    expires_at = excluded.expires_at, finished_at = excluded.finished_at, updated_at = excluded.updated_at${USER_SET}`;

  /** A known outcome also settles lapsed attempts at the same contact under other names. */
  const SETTLE = `
  UPDATE ledger AS o SET state = CASE WHEN o.state = 'expired' THEN 'released' ELSE o.state END, unverified = 0
   WHERE ?11 IN ('done', 'failed') AND o.intent_key <> ?1 AND o.contact_key = ${CONTACT_KEY} AND ${WON}`;

  /** The event: what was asked if it won, otherwise 'refused' with who and why. */
  const event = (columns: string) => `
  INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic, step, receipt, block_reason, blocked_by_agent${USER_COL})
  SELECT ?4, ?7, ?12,
         CASE WHEN x.won THEN ?17 ELSE 'refused' END,
         CASE WHEN x.won THEN ?19
              ELSE 'blocked: ' || CASE WHEN b.state = 'done' THEN 'already done by ' ELSE 'held by ' END || ${BLOCKER_NAME}
                   || CASE WHEN b.target <> ?4 AND b.seen THEN ' as ' || b.target ELSE '' END
                   || CASE WHEN ?16 = 0 AND ?19 IS NOT NULL THEN ' | ' || ?19 ELSE '' END END,
         ?6, CASE WHEN x.won THEN ?14 END, ?20, ?3,
         ${TOPIC}, ?8, ?13,
         CASE WHEN x.won THEN NULL
              WHEN b.intent_key = ?1 AND ?2 IS NOT NULL AND b.contact_key <> ?2 THEN 'other_contact'
              WHEN b.state <> 'done' THEN 'held'
              WHEN ?17 = 'failed' THEN 'final'
              WHEN ?17 = 'done' AND (?21 = 1 OR (b.holder_agent = ?7 AND (?13 IS NULL OR b.receipt IS NULL OR b.receipt = ?13))) THEN 'replay'
              ELSE 'done' END,
         CASE WHEN x.won THEN NULL ELSE b.holder_agent END${USER_VAL}
    FROM (SELECT ${WON} AS won) x
    LEFT JOIN (${BLOCKER}) b ON x.won = 0
   WHERE TRUE
  RETURNING ${columns}`;

  /** A receipt that arrives after done was logged, from the agent that did it. */
  const ATTACH_RECEIPT = `
  UPDATE ledger SET receipt = ?13
   WHERE intent_key = ?1 AND state = 'done' AND receipt IS NULL AND ?13 IS NOT NULL AND ?17 = 'done' AND holder_agent = ?7`;

  /** Give up the caller's own live hold. A done row is never touched. */
  const RELEASE = `
  UPDATE ledger SET state = 'released', token = ?10, expires_at = NULL, updated_at = ?6
   WHERE intent_key = ?1 AND state = 'in_progress' AND expires_at > ?6 AND holder_agent = ?7`;

  return { OWN_TOPIC, CLAIM_TOPIC, CLAIM_TOPIC_SET, NOT_MINE, mayManage, USER_COL, USER_VAL, USER_SET, TOPIC, WON, HEAL, MATCHING, BLOCKER, EXPIRE, AUTO_CLAIM, TAKE, SETTLE, event, ATTACH_RECEIPT, RELEASE };
}

const WITHOUT_TEAM = build(false);
const WITH_TEAM = build(true);

export async function ledgerFor(ctx: HubContext, target: string): Promise<LedgerRow[]> {
  const order = `ORDER BY o.step IS NOT NULL, o.id`;
  const stmt = ctx.team
    ? ctx.env.DB.prepare(`SELECT o.*, ${seen('o', '?2')} AS seen FROM ledger o WHERE o.target = ?1 ${order}`).bind(target, ctx.caller.user)
    : ctx.env.DB.prepare(`SELECT o.*, 1 AS seen FROM ledger o WHERE o.target = ?1 ${order}`).bind(target);
  return (await stmt.all<LedgerRow>()).results;
}
