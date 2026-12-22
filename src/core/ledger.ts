import type { HubContext } from '../env';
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
  token: string;
  key: string;
  expires: number | null;
}

/**
 * One parameter list shared by every statement of a write:
 *  ?1 intent key   ?2 contact key  ?3 url key     ?4 target     ?5 'verb:'
 *  ?6 now          ?7 agent        ?8 step        ?9 contact    ?10 token
 *  ?11 new ledger state            ?12 key id     ?13 receipt   ?14 expires
 *  ?15 finished    ?16 is a claim  ?17 event status             ?18 topic
 *  ?19 note        ?20 url         ?21 caller is an observer
 */
export function intent(ctx: HubContext, input: IntentInput, write: { state: LedgerState; event: string; expires?: number | null }): Intent {
  const { caller, now, env } = ctx;
  const step = input.step || null;
  const contact = normalizeContact(input.contact);
  const verb = `${input.target.split(':')[0]}:`;
  const tok = token();
  const expires = write.expires ?? null;
  const key = intentKey(input.target, step);
  const params = [
    key,
    contact && verb === 'email:' ? `${contact}#${step ?? ''}` : null,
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
  ];
  return {
    token: tok,
    key,
    expires,
    sql(text) {
      // D1 wants exactly as many values as the highest ?N in the statement.
      const used = Math.max(0, ...[...text.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
      return env.DB.prepare(text).bind(...params.slice(0, used));
    },
  };
}

// ── predicates over a ledger row `o` ────────────────────────────────────────

const LIVE = `(o.state = 'in_progress' AND o.expires_at > ?6)`;
/** The contact of this intent: as given, or as recorded on its row. */
const CONTACT_KEY = `COALESCE(?2, (SELECT s.contact_key FROM ledger s WHERE s.intent_key = ?1))`;
/**
 * A differently named row for the same thing. The link rule matches resolve.ts:
 * an item already recorded under this link keeps its own name.
 */
const SAME_THING = `(o.intent_key <> ?1 AND (
    o.contact_key = ${CONTACT_KEY}
    OR (o.url_key = ?3 AND substr(o.target, 1, length(?5)) = ?5 AND o.step IS ?8
        AND NOT EXISTS (SELECT 1 FROM actions r WHERE r.target = ?4 AND r.url_key = ?3 AND r.status <> 'refused'))))`;
/** The same item name was used for a different person: overwriting it would lose the first one. */
const OTHER_CONTACT = `(o.intent_key = ?1 AND ?2 IS NOT NULL AND o.contact_key <> ?2 AND o.state IN ('in_progress', 'done', 'expired'))`;
const BLOCKS = `(
    (o.intent_key = ?1 AND (o.state = 'done' OR (${LIVE} AND o.holder_agent <> ?7)))
    OR ${OTHER_CONTACT}
    OR (${SAME_THING} AND (o.state = 'done' OR ${LIVE})))`;
/** Did this write win? */
export const WON = `EXISTS (SELECT 1 FROM ledger w WHERE w.intent_key = ?1 AND w.token = ?10)`;

// ── statements ──────────────────────────────────────────────────────────────

/**
 * Bring the ledger up to date with a claims row written by a Worker version
 * that doesn't know the ledger (between migrating and deploying). Normally a no-op.
 */
export const HEAL = `
  INSERT INTO ledger (intent_key, target, state, holder_agent, holder_key, token, started_at, expires_at, finished_at, updated_at)
  SELECT c.target, c.target, CASE WHEN c.state = 'done' THEN 'done' ELSE 'in_progress' END, c.holder_agent, c.holder_key, c.token,
         c.claimed_at, CASE WHEN c.state = 'done' THEN NULL ELSE c.expires_at END, CASE WHEN c.state = 'done' THEN c.updated_at END, c.updated_at
    FROM claims c
   WHERE c.target = ?4 AND ?8 IS NULL AND c.state IN ('done', 'claimed', 'in_progress')
  ON CONFLICT(intent_key) DO UPDATE SET
    state = excluded.state, holder_agent = excluded.holder_agent, holder_key = excluded.holder_key, token = excluded.token,
    contact_key = NULL, started_at = excluded.started_at, expires_at = excluded.expires_at, finished_at = excluded.finished_at, updated_at = excluded.updated_at
  WHERE (excluded.state = 'done' AND ledger.state <> 'done')
     OR (excluded.expires_at > ?6 AND ledger.state NOT IN ('done', 'in_progress'))`;

/** This intent's row first, then rows for the same thing under another name. */
export const MATCHING = `SELECT o.* FROM ledger o WHERE o.intent_key = ?1 OR ${SAME_THING} ORDER BY (o.intent_key = ?1) DESC, o.id DESC LIMIT 20`;

/** What stops this write, if anything. Only meaningful when it did not win. */
export const BLOCKER = `SELECT o.* FROM ledger o WHERE ${BLOCKS} ORDER BY (o.intent_key = ?1) DESC, (o.state = 'done') DESC LIMIT 1`;

/** Lapsed holds on the same contact give up their place in the unique index. */
export const EXPIRE = `
  UPDATE ledger AS o SET state = 'expired'
   WHERE o.intent_key <> ?1 AND o.contact_key = ${CONTACT_KEY} AND o.state = 'in_progress' AND o.expires_at <= ?6`;

/** done/failed without a claim: the implicit claim event, written before the ledger row. */
export const AUTO_CLAIM = `
  INSERT INTO actions (target, agent, source_key, status, note, created_at, url, url_key, topic, step)
  SELECT ?4, ?7, ?12, 'claimed', 'auto-claimed by log', ?6, ?20, ?3, COALESCE(?18, (SELECT topic FROM claims WHERE target = ?4)), ?8
   WHERE ?11 IN ('done', 'failed')
     AND NOT EXISTS (SELECT 1 FROM ledger o WHERE ${BLOCKS} OR (o.intent_key = ?1 AND ${LIVE}))`;

/** The write that decides the winner. */
export const TAKE = `
  INSERT INTO ledger (intent_key, target, step, contact, contact_key, url_key, state, holder_agent, holder_key, token,
                      unverified, receipt, started_at, expires_at, finished_at, updated_at)
  SELECT ?1, ?4, ?8, ?9, ?2, ?3, ?11, ?7, ?12, ?10,
         ?11 = 'in_progress' AND EXISTS (SELECT 1 FROM ledger o WHERE ${SAME_THING} AND (o.state IN ('in_progress', 'expired') OR o.unverified = 1)),
         ?13, ?6, ?14, ?15, ?6
   WHERE NOT EXISTS (SELECT 1 FROM ledger o WHERE ${BLOCKS})
  ON CONFLICT(intent_key) DO UPDATE SET
    state = excluded.state, holder_agent = excluded.holder_agent, holder_key = excluded.holder_key, token = excluded.token,
    contact = COALESCE(excluded.contact, ledger.contact), contact_key = COALESCE(excluded.contact_key, ledger.contact_key),
    url_key = COALESCE(excluded.url_key, ledger.url_key), receipt = excluded.receipt,
    attempt = ledger.attempt + (CASE WHEN ledger.state = 'in_progress' AND ledger.expires_at > ?6 THEN 0 ELSE 1 END),
    unverified = CASE
      WHEN excluded.state <> 'in_progress' THEN 0
      WHEN ledger.state = 'expired' OR (ledger.state = 'in_progress' AND (?16 = 1 OR ledger.expires_at <= ?6)) THEN 1
      ELSE MAX(ledger.unverified, excluded.unverified) END,
    started_at = CASE WHEN ledger.state = 'in_progress' AND ledger.expires_at > ?6 THEN ledger.started_at ELSE excluded.started_at END,
    expires_at = excluded.expires_at, finished_at = excluded.finished_at, updated_at = excluded.updated_at`;

/** A known outcome also settles lapsed attempts at the same contact under other names. */
export const SETTLE = `
  UPDATE ledger AS o SET state = CASE WHEN o.state = 'expired' THEN 'released' ELSE o.state END, unverified = 0
   WHERE ?11 IN ('done', 'failed') AND o.intent_key <> ?1 AND o.contact_key = ${CONTACT_KEY} AND ${WON}`;

/** The event: what was asked if it won, otherwise 'refused' with who and why. */
export const event = (columns: string) => `
  INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic, step, receipt, block_reason, blocked_by_agent)
  SELECT ?4, ?7, ?12,
         CASE WHEN x.won THEN ?17 ELSE 'refused' END,
         CASE WHEN x.won THEN ?19
              ELSE 'blocked: ' || CASE WHEN b.state = 'done' THEN 'already done by ' ELSE 'held by ' END || COALESCE(b.holder_agent, 'unknown')
                   || CASE WHEN b.target <> ?4 THEN ' as ' || b.target ELSE '' END
                   || CASE WHEN ?16 = 0 AND ?19 IS NOT NULL THEN ' | ' || ?19 ELSE '' END END,
         ?6, CASE WHEN x.won THEN ?14 END, ?20, ?3,
         COALESCE(?18, (SELECT topic FROM claims WHERE target = ?4)), ?8, ?13,
         CASE WHEN x.won THEN NULL
              WHEN b.intent_key = ?1 AND ?2 IS NOT NULL AND b.contact_key <> ?2 THEN 'other_contact'
              WHEN b.state <> 'done' THEN 'held'
              WHEN ?17 = 'failed' THEN 'final'
              WHEN ?17 = 'done' AND (?21 = 1 OR (b.holder_agent = ?7 AND (?13 IS NULL OR b.receipt IS NULL OR b.receipt = ?13))) THEN 'replay'
              ELSE 'done' END,
         CASE WHEN x.won THEN NULL ELSE b.holder_agent END
    FROM (SELECT ${WON} AS won) x
    LEFT JOIN (${BLOCKER}) b ON x.won = 0
   WHERE TRUE
  RETURNING ${columns}`;

/** A receipt that arrives after done was logged, from the agent that did it. */
export const ATTACH_RECEIPT = `
  UPDATE ledger SET receipt = ?13
   WHERE intent_key = ?1 AND state = 'done' AND receipt IS NULL AND ?13 IS NOT NULL AND ?17 = 'done' AND holder_agent = ?7`;

/** Give up the caller's own live hold. A done row is never touched. */
export const RELEASE = `
  UPDATE ledger SET state = 'released', token = ?10, expires_at = NULL, updated_at = ?6
   WHERE intent_key = ?1 AND state = 'in_progress' AND expires_at > ?6 AND holder_agent = ?7`;

export async function ledgerFor(db: D1Database, target: string): Promise<LedgerRow[]> {
  const { results } = await db.prepare(`SELECT * FROM ledger WHERE target = ?1 ORDER BY step IS NOT NULL, id`).bind(target).all<LedgerRow>();
  return results;
}
