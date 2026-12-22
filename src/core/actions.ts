import type { HubContext } from '../env';
import { HubError } from './errors';
import { intent, intentKey, ledgerFor, type Intent, type IntentInput, type LedgerRow } from './ledger';
import { agentName, personOf, seen, seenEvent, storedAgent, topicOf } from './team';
import { bumpRev, iso, normalizeTopic, relative } from './util';

/**
 * Every event in the log has a status. Lifecycle stages an agent can log:
 *   found        seen/presented; other agents must not present it as new
 *   shortlisted  kept for later; agents may bring it back (e.g. near a deadline)
 *   in_progress  someone is working on it (a hold, like claimed, with a TTL)
 *   done         completed; nobody repeats it
 *   failed       attempted, did not work
 *   dismissed    rejected; never present it again as new
 *   released     a hold given up without an outcome
 * plus events only the hub writes: claimed, refused (a blocked duplicate), reopened.
 */
export const STATUSES = ['claimed', 'found', 'shortlisted', 'in_progress', 'done', 'failed', 'dismissed', 'released', 'refused', 'reopened'] as const;
export type Status = (typeof STATUSES)[number];
export const LOG_STATUSES = ['found', 'shortlisted', 'in_progress', 'done', 'failed', 'dismissed', 'released'] as const;
export type LogStatus = (typeof LOG_STATUSES)[number];
/** Stages that record knowledge rather than an attempt: no implicit claim event. */
const STAGE_ONLY: readonly LogStatus[] = ['found', 'shortlisted', 'dismissed'];
/**
 * Stage writes that are recorded as events but leave the item's state alone:
 * a done item stays done (only the hub owner can reopen it), and re-finding a
 * shortlisted or dismissed item does not erase that decision.
 */
const KEEP = `((claims.state = 'done' AND excluded.state IN ('found','shortlisted','dismissed'))
            OR (claims.state IN ('shortlisted','dismissed') AND excluded.state = 'found'))`;
function keepsState(prior: ClaimState | undefined, status: LogStatus): boolean {
  return (prior === 'done' && (status === 'found' || status === 'shortlisted' || status === 'dismissed')) ||
    ((prior === 'shortlisted' || prior === 'dismissed') && status === 'found');
}

/** Derived state of a target. 'expired' = a hold whose TTL has passed (free to claim). */
export type TargetState = 'free' | 'expired' | Exclude<Status, 'refused'>;

/** SQL: the claims row is a live hold (claimed or in_progress, not expired). ?N = now. */
const HOLD = `state IN ('claimed','in_progress')`;

export const DEFAULT_TTL_MINUTES = 30;
export const MIN_TTL_MINUTES = 5;
export const MAX_TTL_MINUTES = 1440;
export const DEFAULT_IN_PROGRESS_MINUTES = 1440;
export const MAX_IN_PROGRESS_MINUTES = 10080;

export interface ActionRow {
  id: number;
  target: string;
  agent: string;
  source_key: string;
  status: Status;
  note: string | null;
  created_at: number;
  claim_expires_at: number | null;
  url: string | null;
  topic: string | null;
  step: string | null;
  receipt: string | null;
  block_reason: string | null;
  blocked_by_agent: string | null;
  user_id?: string;
}

type ClaimState = Exclude<TargetState, 'free' | 'expired'>;

export interface ClaimRow {
  target: string;
  state: ClaimState;
  holder_agent: string | null;
  holder_key: string | null;
  token: string;
  claimed_at: number | null;
  expires_at: number | null;
  updated_at: number;
  topic: string | null;
  user_id?: string;
}

export interface ActionView {
  id: number;
  target: string;
  agent: string;
  /** The person the agent works for. */
  user?: string;
  status: Status;
  note: string | null;
  created_at: string;
  claim_expires_at: string | null;
  url: string | null;
  topic: string | null;
  /** Present only when set. */
  step?: string;
  receipt?: string;
  block_reason?: string;
  blocked_by?: string;
}

export function toActionView(ctx: HubContext, r: ActionRow): ActionView {
  const view: ActionView = {
    id: r.id,
    target: r.target,
    agent: agentName(ctx, r.agent),
    status: r.status,
    note: r.note,
    created_at: iso(r.created_at)!,
    claim_expires_at: iso(r.claim_expires_at),
    url: r.url ?? null,
    topic: r.topic ?? null,
  };
  if (r.user_id) view.user = r.user_id;
  if (r.step) view.step = r.step;
  if (r.receipt) view.receipt = r.receipt;
  if (r.block_reason) view.block_reason = r.block_reason;
  if (r.blocked_by_agent) view.blocked_by = agentName(ctx, r.blocked_by_agent);
  return view;
}

const ACTION_COLUMNS = 'id, target, agent, source_key, status, note, created_at, claim_expires_at, url, topic, step, receipt, block_reason, blocked_by_agent';
export const actionColumns = (ctx: HubContext) => (ctx.team ? `${ACTION_COLUMNS}, user_id` : ACTION_COLUMNS);

export function stateOf(claim: Pick<ClaimRow, 'state' | 'expires_at'> | null, now: number): TargetState {
  if (!claim) return 'free';
  if (claim.state === 'claimed' || claim.state === 'in_progress') return (claim.expires_at ?? 0) > now ? claim.state : 'expired';
  return claim.state;
}

// ── one item, as the caller may see it ──────────────────────────────────────

/** The team's row for an item plus, with teams, the caller's own view of it (m_*). */
export interface ItemRow extends ClaimRow {
  last_note?: string | null;
  person?: string;
  seen?: number;
  m_state?: ClaimState | null;
  m_agent?: string | null;
  m_topic?: string | null;
  m_updated_at?: number | null;
  m_note?: string | null;
}

export interface ItemView {
  row: ClaimRow;
  note: string | null;
  /** The caller's own record (as opposed to a teammate's). */
  mine: boolean;
  /** A teammate's private item: only who, when and that it is taken or done. */
  private: boolean;
}

/** The latest note recorded for the item's current stage. */
const lastNote = (ctx: HubContext, target: string, state: string, me: string, mineOnly = false) =>
  `(SELECT a.note FROM actions a WHERE a.target = ${target} AND a.status = ${state}
      ${ctx.team ? (mineOnly ? `AND a.user_id = ${me}` : `AND ${seenEvent('a', me)}`) : ''} ORDER BY a.id DESC LIMIT 1)`;

/** Columns and join for ItemRow over `claims c`. `me` is the SQL parameter holding the caller's person. */
export const itemColumns = (ctx: HubContext, me: string, notes = true) =>
  ctx.team
    ? `c.*, ${personOf('c')} AS person, ${seen('c', me)} AS seen, m.state AS m_state, m.agent AS m_agent, m.topic AS m_topic, m.updated_at AS m_updated_at
       ${notes ? `, ${lastNote(ctx, 'c.target', 'c.state', me)} AS last_note, ${lastNote(ctx, 'c.target', 'm.state', me, true)} AS m_note` : ''}`
    : `c.*, ${lastNote(ctx, 'c.target', 'c.state', me)} AS last_note`;
export const itemJoin = (ctx: HubContext, me: string) => (ctx.team ? `LEFT JOIN person_items m ON m.target = c.target AND m.user_id = ${me}` : '');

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
  const state = row.m_state === 'done' ? 'reopened' : row.m_state;
  return { row: { ...row, state, holder_agent: row.m_agent ?? null, holder_key: null, topic: row.m_topic ?? null, expires_at: row.m_updated_at!, updated_at: row.m_updated_at! }, note: row.m_note ?? null, mine: true, private: false };
}

async function getItem(ctx: HubContext, target: string): Promise<ItemRow | null> {
  return ctx.env.DB.prepare(`SELECT ${itemColumns(ctx, '?2')} FROM claims c ${itemJoin(ctx, '?2')} WHERE c.target = ?1`)
    .bind(target, ...(ctx.team ? [ctx.caller.user] : []))
    .first<ItemRow>();
}

export async function targetHistory(ctx: HubContext, target: string, limit = 50): Promise<ActionRow[]> {
  const { results } = await ctx.env.DB
    .prepare(`SELECT ${actionColumns(ctx)} FROM actions a WHERE a.target = ?1 ${ctx.team ? `AND ${seenEvent('a', '?3')}` : ''} ORDER BY a.id DESC LIMIT ?2`)
    .bind(target, limit, ...(ctx.team ? [ctx.caller.user] : []))
    .all<ActionRow>();
  return results;
}

// ── check ───────────────────────────────────────────────────────────────────

export interface CheckResult {
  target: string;
  state: TargetState;
  can_claim: boolean;
  holder: string | null;
  topic: string | null;
  expires_at: string | null;
  updated_at: string | null;
  advice: string;
  history: ActionView[];
  /** Set when done: what the agent that did it got back (message id, booking reference, link). */
  receipt?: string;
  /** Set when an earlier attempt ended without a logged outcome. */
  outcome_unknown?: true;
  /** A teammate's private item: details are left out. */
  private?: true;
  /** Follow-up steps of this item, if any. */
  steps?: Array<{ step: string; state: string; holder: string | null; expires_at: string | null; receipt: string | null }>;
}

function adviceFor(state: TargetState, claim: ClaimRow | null, ctx: HubContext): string {
  const { caller, now } = ctx;
  const who = agentName(ctx, claim?.holder_agent ?? null) ?? 'another agent';
  switch (state) {
    case 'free':
      return 'No agent has recorded this item. It is new: you may present it, and claim it before acting on it.';
    case 'expired':
      return `A hold by ${who} expired ${relative(claim!.expires_at!, now)} without an outcome. You may claim it, but verify first whether the action already happened.`;
    case 'claimed':
    case 'in_progress':
      return claim!.holder_agent === caller.agent
        ? `You hold this (expires ${relative(claim!.expires_at!, now)}). Finish the work and call log with done or failed.`
        : `${who} is working on this right now (until ${relative(claim!.expires_at!, now)}). Do not act on it; pick something else.`;
    case 'found':
      return `Already found by ${who} ${relative(claim!.updated_at, now)}. Do not present it as new. You may still act on it (claim first).`;
    case 'shortlisted':
      return `Shortlisted by ${who} ${relative(claim!.updated_at, now)}. You may bring it back (e.g. near a deadline), saying it was shortlisted earlier; do not present it as new.`;
    case 'dismissed':
      return `Dismissed by ${who} ${relative(claim!.updated_at, now)}. Do not present it again unless the user asks for it.`;
    case 'done':
      return `Already done by ${who} ${relative(claim!.updated_at, now)}. Do not repeat it. Only the hub owner can reopen it.`;
    case 'failed':
      return `The last attempt by ${who} failed ${relative(claim!.updated_at, now)}. Read the history note, then claim it if a retry makes sense.`;
    case 'released':
      return `${who} released this ${relative(claim!.updated_at, now)} without finishing. You may claim it.`;
    case 'reopened':
      return 'The hub owner reopened this item. You may claim it.';
  }
}

export async function check(ctx: HubContext, target: string): Promise<CheckResult> {
  const [item, history, ledger] = await Promise.all([getItem(ctx, target), targetHistory(ctx, target, 20), ledgerFor(ctx, target)]);
  const view = viewOf(ctx, item);
  const claim = view?.row ?? null;
  const state = stateOf(claim, ctx.now);
  const held = state === 'claimed' || state === 'in_progress';
  const canClaim = state !== 'done' && (!held || claim!.holder_agent === ctx.caller.agent);
  const own = ledger.find((r) => !r.step);
  const steps = ledger.filter((r) => r.step && r.seen);
  const result: CheckResult = {
    target,
    state,
    can_claim: canClaim,
    holder: agentName(ctx, claim?.holder_agent ?? null),
    topic: claim?.topic ?? null,
    expires_at: held ? iso(claim!.expires_at) : null,
    updated_at: iso(claim?.updated_at),
    advice: adviceFor(state, claim, ctx),
    history: history.map((a) => toActionView(ctx, a)),
  };
  if (view?.private) result.private = true;
  if (state === 'done' && own?.receipt && own.seen) result.receipt = own.receipt;
  if (own && (own.unverified === 1 || own.state === 'expired' || (own.state === 'in_progress' && (own.expires_at ?? 0) <= ctx.now))) result.outcome_unknown = true;
  if (steps.length) {
    result.steps = steps.map((r) => ({
      step: r.step!,
      state: r.state === 'in_progress' && (r.expires_at ?? 0) <= ctx.now ? 'expired' : r.state,
      holder: agentName(ctx, r.holder_agent),
      expires_at: iso(r.expires_at),
      receipt: r.receipt,
    }));
  }
  return result;
}

// ── claim ───────────────────────────────────────────────────────────────────

export interface ClaimInput extends IntentInput {
  ttl_minutes?: number;
}

export interface ClaimResult {
  claimed: boolean;
  status: 'claimed' | 'refused';
  target: string;
  renewed: boolean;
  expires_at: string | null;
  /** Set when refused: why, and who holds it. */
  reason?: 'held' | 'done';
  held_by?: string | null;
  held_until?: string | null;
  took_over_from?: string;
  event_id: number;
  advice: string;
  step?: string;
  /** Claimed, but an earlier attempt never logged an outcome: the action may already have happened. */
  outcome_unknown?: true;
  previous_attempt?: { by: string | null; at: string | null };
  /** Refused because it is done. */
  already_done?: AlreadyDone;
}

export interface AlreadyDone {
  by: string | null;
  at: string | null;
  receipt: string | null;
  /** Set when it was recorded under another item name (same contact or same link). */
  recorded_as?: string;
  /** Done by a teammate in a topic they don't share: the receipt and any other name are left out. */
  private?: true;
}

function alreadyDone(ctx: HubContext, row: LedgerRow, target: string): AlreadyDone {
  const out: AlreadyDone = { by: agentName(ctx, row.holder_agent), at: iso(row.finished_at ?? row.updated_at), receipt: row.seen ? row.receipt : null };
  if (!row.seen) out.private = true;
  else if (row.target !== target) out.recorded_as = row.target;
  return out;
}

/** "ALREADY DONE by grok 2h ago. Receipt: <id>." */
export function alreadyDoneText(d: AlreadyDone, now: number): string {
  return `ALREADY DONE by ${d.by ?? 'another agent'}${d.at ? ` ${relative(Date.parse(d.at), now)}` : ''}${d.recorded_as ? ` as ${d.recorded_as}` : ''}. ${d.receipt ? `Receipt: ${d.receipt}` : d.private ? 'The details are private.' : 'No receipt was recorded.'}`;
}

const isLiveRow = (r: LedgerRow | undefined, now: number): boolean => r?.state === 'in_progress' && (r.expires_at ?? 0) > now;

/** The same item name was already used for another person. */
const otherContact = (it: Intent, row: LedgerRow): boolean => row.intent_key === it.key && !!it.contactKey && !!row.contact_key && row.contact_key !== it.contactKey;

const nameClash = (row: LedgerRow): string =>
  `${row.target} was used for a different contact${row.seen && row.contact ? ` (${row.contact})` : ''}. Give this one its own item name, e.g. with the person's name in it, and claim again.`;

/**
 * Atomic claim. The ledger decides: one conditional INSERT (TAKE) that only
 * goes through when the intent, its contact and its link are neither done nor
 * held by someone else. D1 runs a batch as a single serialized transaction, so
 * of any number of simultaneous claims exactly one write matches; the claims
 * row and the event then follow the ledger row's token in the same transaction.
 */
export async function claim(ctx: HubContext, input: ClaimInput): Promise<ClaimResult> {
  const { now, caller } = ctx;
  const db = ctx.env.DB;
  const expires = now + (input.ttl_minutes ?? DEFAULT_TTL_MINUTES) * 60_000;
  const it = intent(ctx, input, { state: 'in_progress', event: 'claimed', expires });
  const { q } = it;

  const results = await db.batch([
    it.sql(q.HEAL),
    // 1: matching rows before the write (reporting only)
    it.sql(q.MATCHING),
    it.sql(q.EXPIRE),
    // 3: the conditional write that decides the winner
    it.sql(q.TAKE),
    // 4: the item's current state follows, for the item itself (steps live in the ledger only)
    it.sql(
      `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic${q.USER_COL})
       SELECT ?4, 'claimed', ?7, ?12, ?10, ?6, ?14, ?6, ${q.CLAIM_TOPIC}${q.USER_VAL} WHERE ?8 IS NULL AND ${q.WON}
       ON CONFLICT(target) DO UPDATE SET
         state = 'claimed', holder_agent = excluded.holder_agent, holder_key = excluded.holder_key,
         token = excluded.token, expires_at = excluded.expires_at, updated_at = excluded.updated_at,
         ${q.CLAIM_TOPIC_SET},
         claimed_at = CASE WHEN claims.${HOLD} AND claims.holder_agent = excluded.holder_agent AND claims.expires_at > ?6
                           THEN claims.claimed_at ELSE excluded.claimed_at END`,
    ),
    // 5: the event, claimed or refused
    it.sql(q.event(actionColumns(ctx))),
    // 6, 7: the row we now hold, or what stopped us
    it.sql(`SELECT * FROM ledger WHERE intent_key = ?1`),
    it.sql(q.BLOCKER),
    bumpRev(db),
  ]);

  const matching = results[1]!.results as unknown as LedgerRow[];
  const ev = results[5]!.results[0] as ActionRow | undefined;
  if (!ev) throw new Error('claim batch returned no event');
  const step = input.step ? { step: input.step } : {};

  if (ev.status === 'claimed') {
    const held = results[6]!.results[0] as unknown as LedgerRow;
    const prior = matching.find((r) => r.intent_key === it.key);
    const result: ClaimResult = {
      claimed: true,
      status: 'claimed',
      target: input.target,
      renewed: isLiveRow(prior, now) && prior!.holder_agent === caller.agent,
      expires_at: iso(expires),
      event_id: ev.id,
      advice: `You hold ${it.key} until ${iso(expires)}. Do the work, then call log with done or failed (or released if you stop).`,
      ...step,
    };
    const lapsed = matching.find((r) => r.state === 'expired' || (r.state === 'in_progress' && !isLiveRow(r, now)));
    if (lapsed?.holder_agent && lapsed.holder_agent !== caller.agent) result.took_over_from = agentName(ctx, lapsed.holder_agent);
    if (held.unverified === 1) {
      const before = lapsed ?? prior ?? matching[0];
      const by = agentName(ctx, before?.holder_agent ?? null);
      result.outcome_unknown = true;
      result.previous_attempt = { by, at: iso(before?.started_at) };
      result.advice =
        `OUTCOME UNKNOWN: an earlier attempt by ${by ?? 'an agent'} never logged a result, so the action may already have happened. ` +
        `VERIFY BEFORE ACTING (sent folder, booking or order page, confirmation email). If it happened, do not repeat it: call log with done and the receipt. ` +
        `If it did not, go ahead. If you can't tell, ask the user. You hold ${it.key} until ${iso(expires)}.`;
    }
    return result;
  }

  const by = results[7]!.results[0] as unknown as LedgerRow | undefined;
  if (!by) throw new Error('refused claim has no blocker');
  const done = by.state === 'done';
  const who = agentName(ctx, by.holder_agent) ?? 'another agent';
  const as = by.target === input.target ? '' : by.seen ? ` (recorded as ${by.target})` : ' (under another name)';
  const result: ClaimResult = {
    claimed: false,
    status: 'refused',
    target: input.target,
    renewed: false,
    expires_at: null,
    reason: done ? 'done' : 'held',
    held_by: agentName(ctx, by.holder_agent),
    held_until: done ? null : iso(by.expires_at),
    event_id: ev.id,
    advice: done
      ? `STOP: ${who} already completed ${it.key}${as}. Do not do it again. Only if the user wants a deliberate follow-up, claim it with a step, e.g. step "follow-up-1".`
      : `STOP: ${who} is working on ${it.key}${as} until ${iso(by.expires_at)}. Do not act on it.`,
    ...step,
  };
  if (otherContact(it, by)) result.advice = `STOP: ${nameClash(by)}`;
  else if (done) result.already_done = alreadyDone(ctx, by, input.target);
  return result;
}

// ── log ─────────────────────────────────────────────────────────────────────

export interface LogInput extends IntentInput {
  status: LogStatus;
  /** in_progress only: how long the hold lasts. */
  ttl_minutes?: number;
}

export interface LogResult {
  logged: true;
  target: string;
  status: LogStatus;
  /** The item's state after this call (a done item stays done). */
  state: LogStatus;
  event_id: number;
  auto_claimed: boolean;
  /** Set when the item was already known before this call: a duplicate the agent should have caught with briefing/check. */
  already_found?: { by: string; stage: string; at: string; ago: string; note: string | null };
  /** done on something already done: the first record and its receipt stand. */
  already_done?: AlreadyDone;
  receipt?: string;
  step?: string;
  expires_at?: string;
  warnings: Array<{ code: string; message: string }>;
}

/**
 * Record a stage or outcome. Works whether or not the caller claimed first: for
 * done/failed on a free item the implicit claim and the outcome are written in
 * the same transaction. Blocks: a live hold by a different agent, and any
 * change to a done item. released requires the caller's own hold.
 */
export async function log(ctx: HubContext, input: LogInput): Promise<LogResult> {
  const plan = planLog(ctx, input);
  const results = await ctx.env.DB.batch([...plan.stmts, bumpRev(ctx.env.DB)]);
  const out = plan.finish(results.slice(0, plan.stmts.length));
  if (out instanceof HubError) throw out;
  return out;
}

export const MAX_LOG_MANY = 50;

export type LogManyItem = { ok: true; result: LogResult } | { ok: false; target: string; status: LogStatus; error: ReturnType<HubError['toBody']> };

/**
 * log for a whole list: every item gets exactly the rules of log, and all writes
 * go to the database as ONE batch (a single transaction and round trip). An item
 * refused by the rules (held by another agent, done item moved back) is reported
 * per item; the others are recorded.
 */
export async function logMany(ctx: HubContext, inputs: LogInput[]): Promise<LogManyItem[]> {
  const plans = inputs.map((input) => planLog(ctx, input));
  const stmts = plans.flatMap((p) => p.stmts);
  const results = await ctx.env.DB.batch([...stmts, bumpRev(ctx.env.DB)]);
  let i = 0;
  return plans.map((p, n) => {
    const out = p.finish(results.slice(i, (i += p.stmts.length)));
    return out instanceof HubError ? { ok: false, target: inputs[n]!.target, status: inputs[n]!.status, error: out.toBody() } : { ok: true, result: out };
  });
}

/** The item before the write. */
const prior = (ctx: HubContext) => `SELECT ${itemColumns(ctx, '?22')} FROM claims c ${itemJoin(ctx, '?22')} WHERE c.target = ?4`;

interface LogPlan {
  stmts: D1PreparedStatement[];
  finish(results: D1Result[]): LogResult | HubError;
}

/** The statements for one log write, and how to read their results. No I/O. */
function planLog(ctx: HubContext, input: LogInput): LogPlan {
  if (input.status === 'released') return planRelease(ctx, input);
  if (STAGE_ONLY.includes(input.status)) return planStage(ctx, input);
  return planAttempt(ctx, input);
}

function planRelease(ctx: HubContext, input: LogInput): LogPlan {
  const { now } = ctx;
  const it = intent(ctx, { ...input, receipt: null }, { state: 'released', event: 'released' });
  const { q } = it;
  return {
    stmts: [
      it.sql(q.HEAL),
      it.sql(q.MATCHING),
      it.sql(q.RELEASE),
      it.sql(
        `UPDATE claims SET state = 'released', token = ?10, expires_at = NULL, updated_at = ?6
          WHERE target = ?4 AND ?8 IS NULL AND ${HOLD} AND ${q.WON}`,
      ),
      it.sql(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic, step${q.USER_COL})
         SELECT ?4, ?7, ?12, 'released', ?19, ?6, ${q.OWN_TOPIC}, ?8${q.USER_VAL} WHERE ${q.WON}
         RETURNING ${actionColumns(ctx)}`,
      ),
    ],
    finish(results) {
      const prior = (results[1]!.results as unknown as LedgerRow[]).find((r) => r.intent_key === it.key);
      const ev = results[4]!.results[0] as ActionRow | undefined;
      if (!ev) {
        const live = isLiveRow(prior, now);
        const done = prior?.state === 'done' ? alreadyDone(ctx, prior, input.target) : null;
        return new HubError(
          'not_holder',
          live
            ? `${it.key} is held by ${agentName(ctx, prior!.holder_agent)}, not you; you can't release it.`
            : `You have no live claim on ${it.key}, so there is nothing to release.${done ? ` ${alreadyDoneText(done, now)}` : ''}`,
          {
            field: 'target',
            hint: live
              ? 'Only the agent holding a claim can release it. Wait for it to finish or expire.'
              : 'Release is only for giving up a hold you have. To record a stage or outcome, use found, shortlisted, done, failed or dismissed.',
            details: { state: !prior || (!prior.seen && !live && !done) ? 'free' : prior.state === 'in_progress' && !live ? 'expired' : prior.state, holder: prior && (prior.seen || live || done) ? agentName(ctx, prior.holder_agent) : null, ...(done ? { already_done: done } : {}) },
          },
        );
      }
      const result: LogResult = { logged: true, target: input.target, status: 'released', state: 'released', event_id: ev.id, auto_claimed: false, warnings: [] };
      if (input.step) result.step = input.step;
      return result;
    },
  };
}

/** found, shortlisted, dismissed: knowledge about the item, not an attempt. A step has no meaning here. */
function planStage(ctx: HubContext, input: LogInput): LogPlan {
  const { now } = ctx;
  const it = intent(ctx, { ...input, step: null, receipt: null }, { state: 'released', event: input.status });
  const { q } = it;
  return {
    stmts: [
      it.sql(prior(ctx)),
      // The caller's own hold ends when it files the item under a stage.
      it.sql(q.HEAL),
      it.sql(q.RELEASE),
      it.sql(
        `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic${q.USER_COL})
         SELECT ?4, ?17, ?7, ?12, ?10, ?6, NULL, ?6, ${q.CLAIM_TOPIC}${q.USER_VAL} WHERE TRUE
         ON CONFLICT(target) DO UPDATE SET
           state        = CASE WHEN ${KEEP} OR ${q.NOT_MINE} THEN claims.state ELSE excluded.state END,
           holder_agent = CASE WHEN ${KEEP} OR ${q.NOT_MINE} THEN claims.holder_agent ELSE excluded.holder_agent END,
           holder_key   = CASE WHEN ${KEEP} OR ${q.NOT_MINE} THEN claims.holder_key ELSE excluded.holder_key END,
           updated_at   = CASE WHEN ${KEEP} OR ${q.NOT_MINE} THEN claims.updated_at ELSE excluded.updated_at END,
           token = excluded.token,
           expires_at = CASE WHEN ${q.NOT_MINE} THEN claims.expires_at ELSE excluded.expires_at END,
           topic = CASE WHEN ${q.NOT_MINE} THEN claims.topic ELSE COALESCE(excluded.topic, claims.topic) END,
           claimed_at = CASE WHEN ${q.NOT_MINE} OR (claims.${HOLD} AND claims.expires_at > ?6) THEN claims.claimed_at ELSE excluded.claimed_at END
         WHERE NOT (claims.${HOLD} AND claims.expires_at > ?6 AND claims.holder_agent <> excluded.holder_agent)`,
      ),
      it.sql(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, url, url_key, topic${q.USER_COL})
         SELECT ?4, ?7, ?12, ?17, ?19, ?6, ?20, ?3, ${ctx.team ? q.TOPIC : 'topic'}${q.USER_VAL} FROM claims WHERE target = ?4 AND token = ?10
         RETURNING ${actionColumns(ctx)}`,
      ),
    ],
    finish(results) {
      const item = results[0]!.results[0] as unknown as ItemRow | undefined;
      const ev = results[4]!.results[0] as ActionRow | undefined;
      if (!ev) return heldError(input, agentName(ctx, item?.holder_agent ?? null), item?.expires_at ?? null);
      const view = viewOf(ctx, item);
      const prior = view?.row ?? null;

      const result: LogResult = {
        logged: true,
        target: input.target,
        status: input.status,
        state: prior && (view!.mine || prior.state === 'done') && keepsState(prior.state, input.status) ? (prior.state as LogStatus) : input.status,
        event_id: ev.id,
        auto_claimed: false,
        warnings: [],
      };
      // A duplicate: presenting as new (found) something any agent already recorded, or filing a done item again.
      const priorState = stateOf(prior, now);
      const known =
        prior && ((input.status === 'found' && ['found', 'shortlisted', 'in_progress', 'done', 'dismissed'].includes(priorState)) || priorState === 'done');
      if (known) markKnown(result, { by: agentName(ctx, prior.holder_agent), stage: prior.state, at: prior.updated_at, note: view!.note }, now);
      return result;
    },
  };
}

/** in_progress, done, failed: an attempt at the action. Goes through the ledger like claim does. */
function planAttempt(ctx: HubContext, input: LogInput): LogPlan {
  const { now } = ctx;
  const status = input.status as 'in_progress' | 'done' | 'failed';
  const expires = status === 'in_progress' ? now + (input.ttl_minutes ?? DEFAULT_IN_PROGRESS_MINUTES) * 60_000 : null;
  const it = intent(ctx, input, { state: status, event: status, expires });
  const { q } = it;
  return {
    stmts: [
      it.sql(prior(ctx)),
      it.sql(q.HEAL),
      it.sql(q.EXPIRE),
      // 3: implicit claim event (done/failed), only when nobody holds the item
      it.sql(q.AUTO_CLAIM),
      // 4: the conditional write that decides the winner
      it.sql(q.TAKE),
      it.sql(q.SETTLE),
      it.sql(
        `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic${q.USER_COL})
         SELECT ?4, ?17, ?7, ?12, ?10, ?6, ?14, ?6, ${q.CLAIM_TOPIC}${q.USER_VAL} WHERE ?8 IS NULL AND ${q.WON}
         ON CONFLICT(target) DO UPDATE SET
           state = excluded.state, holder_agent = excluded.holder_agent, holder_key = excluded.holder_key, updated_at = excluded.updated_at,
           token = excluded.token, expires_at = excluded.expires_at,
           ${q.CLAIM_TOPIC_SET},
           claimed_at = CASE WHEN claims.${HOLD} AND claims.expires_at > ?6 THEN claims.claimed_at ELSE excluded.claimed_at END`,
      ),
      // 7: the event, or 'refused'
      it.sql(q.event(actionColumns(ctx))),
      it.sql(q.ATTACH_RECEIPT),
      it.sql(q.BLOCKER),
    ],
    finish(results) {
      const view = viewOf(ctx, results[0]!.results[0] as unknown as ItemRow | undefined);
      const ev = results[7]!.results[0] as ActionRow | undefined;
      if (!ev) throw new Error('log batch returned no event');
      const result: LogResult = { logged: true, target: input.target, status, state: status, event_id: ev.id, auto_claimed: results[3]!.meta.changes > 0, warnings: [] };
      if (input.step) result.step = input.step;

      if (ev.status !== 'refused') {
        if (ev.receipt) result.receipt = ev.receipt;
        if (expires) result.expires_at = iso(expires)!;
        if (result.auto_claimed) {
          result.warnings.push({ code: 'no_prior_claim', message: 'Recorded with an automatic claim. Next time call claim before an irreversible action, so other agents know you are on it.' });
        }
        return result;
      }

      const by = results[9]!.results[0] as unknown as LedgerRow | undefined;
      if (!by) throw new Error('refused log has no blocker');
      if (otherContact(it, by)) {
        return new HubError('conflict', nameClash(by), { field: 'target', hint: 'One item is one person. Use a separate item name per contact.', details: { contact: by.seen ? by.contact : null, state: by.state } });
      }
      if (by.state !== 'done') return heldError(input, agentName(ctx, by.holder_agent), by.expires_at);

      const done = alreadyDone(ctx, by, input.target);
      if (status !== 'done') {
        const who = done.by ?? 'another agent';
        return new HubError('conflict', `${it.key} was already done by ${who} ${relative(by.finished_at ?? by.updated_at, now)}; it can't move back to ${status}. ${alreadyDoneText(done, now)}`, {
          field: 'status',
          hint: 'A done item is final for agents. Do not repeat it or present it as new. Only the hub owner can reopen it (dashboard).',
          details: { state: 'done', by: done.by, at: iso(by.finished_at ?? by.updated_at), already_done: done },
        });
      }
      result.already_done = done;
      markKnown(result, { by: done.by, stage: 'done', at: by.finished_at ?? by.updated_at, note: input.step || !by.seen ? null : (view?.note ?? null) }, now);
      return result;
    },
  };
}

function heldError(input: LogInput, holder: string | null, expiresAt: number | null): HubError {
  return new HubError('claim_held', `${holder ?? 'Another agent'} is working on ${intentKey(input.target, input.step)}; your ${input.status} was not recorded.`, {
    field: 'target',
    hint: `Don't work on items another agent holds. Call check("${input.target}") to see who holds it and until when.`,
    details: { holder, expires_at: iso(expiresAt) },
  });
}

function markKnown(result: LogResult, known: { by: string | null; stage: ClaimState; at: number; note: string | null }, now: number): void {
  const by = known.by ?? 'another agent';
  const ago = relative(known.at, now);
  const { stage } = known;
  result.already_found = { by, stage, at: iso(known.at)!, ago, note: known.note };
  const verb = (stage === 'done' || stage === 'found') && (result.status === 'found' || result.status === 'done') ? 'found' : stage === 'in_progress' ? 'in progress' : stage;
  result.warnings.push({
    code: 'already_found',
    message: `already ${verb} by ${by} ${ago}. This duplicates an existing item: do not present it as new, and call briefing BEFORE choosing items next time.`,
  });
}

// ── recent ──────────────────────────────────────────────────────────────────

export interface RecentInput {
  limit?: number;
  agent?: string;
  status?: Status;
  target_prefix?: string;
  topic?: string;
}

export async function recent(ctx: HubContext, input: RecentInput): Promise<{ actions: ActionView[] }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.agent) {
    params.push(storedAgent(ctx, input.agent.toLowerCase()));
    where.push(`agent = ?${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    where.push(`status = ?${params.length}`);
  }
  if (input.topic) {
    params.push(normalizeTopic(input.topic));
    where.push(`topic = ?${params.length}`);
  }
  if (input.target_prefix) {
    params.push(`${input.target_prefix.toLowerCase().replace(/[%_]/g, '')}%`);
    where.push(`target LIKE ?${params.length}`);
  }
  if (ctx.team) {
    params.push(ctx.caller.user);
    where.push(seenEvent('a', `?${params.length}`));
  }
  params.push(input.limit ?? 20);
  const { results } = await ctx.env.DB.prepare(
    `SELECT ${actionColumns(ctx)} FROM actions a ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?${params.length}`,
  )
    .bind(...params)
    .all<ActionRow>();
  return { actions: results.map((a) => toActionView(ctx, a)) };
}

/** Live holds: items, plus follow-up steps (which exist only in the ledger). */
export type OpenClaimRow = ClaimRow & { step: string | null };
export function openClaimsStatement(ctx: HubContext): D1PreparedStatement {
  const { team, now } = ctx;
  return ctx.env.DB
    .prepare(
      `SELECT target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic, NULL AS step
         FROM claims c WHERE ${HOLD} AND expires_at > ?1 ${team ? `AND ${seen('c', '?2')}` : ''}
       UNION ALL
       SELECT l.target, 'claimed', l.holder_agent, l.holder_key, l.token, l.started_at, l.expires_at, l.updated_at,
              ${team ? topicOf(personOf('l'), 'l.target') : '(SELECT topic FROM claims c WHERE c.target = l.target)'}, l.step
         FROM ledger l WHERE l.step IS NOT NULL AND l.state = 'in_progress' AND l.expires_at > ?1 ${team ? `AND ${seen('l', '?2')}` : ''}
       ORDER BY expires_at ASC LIMIT 100`,
    )
    .bind(now, ...(team ? [ctx.caller.user] : []));
}
export async function openClaims(ctx: HubContext): Promise<OpenClaimRow[]> {
  return (await openClaimsStatement(ctx).all<OpenClaimRow>()).results;
}

// ── admin-only operations (dashboard) ───────────────────────────────────────

/**
 * Set a done or dismissed item (or one step of it) back to free and record a
 * 'reopened' event, e.g. a recurring task, next cycle. The only way out of
 * done. The old receipt stays on the original done event. A teammate can only
 * reopen what their own agents did; a dismissal is personal, so only one's own.
 */
export async function reopen(ctx: HubContext, target: string, note?: string, step?: string): Promise<ActionView> {
  const db = ctx.env.DB;
  const it = intent(ctx, { target, step, note: note?.trim() || 'reopened from dashboard' }, { state: 'reopened', event: 'reopened' });
  const { q } = it;
  const results = await db.batch([
    it.sql(q.HEAL),
    it.sql(
      `UPDATE ledger SET state = 'reopened', holder_agent = NULL, holder_key = NULL, token = ?10, unverified = 0, receipt = NULL,
              started_at = NULL, expires_at = NULL, finished_at = NULL, updated_at = ?6
        WHERE intent_key = ?1 AND state = 'done' AND ${q.mayManage('ledger')}`,
    ),
    it.sql(
      `UPDATE claims SET state = 'reopened', holder_agent = NULL, holder_key = NULL, token = ?10,
              claimed_at = NULL, expires_at = NULL, updated_at = ?6
        WHERE target = ?4 AND ?8 IS NULL AND (${ctx.team ? `(state = 'done' AND ${q.WON}) OR (state = 'dismissed' AND ${personOf('claims')} = ?22)` : `state IN ('done', 'dismissed')`})`,
    ),
    it.sql(
      `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic, step${q.USER_COL})
       SELECT ?4, ?7, ?12, 'reopened', ?19, ?6, ${q.OWN_TOPIC}, ?8${q.USER_VAL}
        WHERE ${q.WON} OR EXISTS (SELECT 1 FROM claims WHERE target = ?4 AND token = ?10)
           ${ctx.team ? `OR (?8 IS NULL AND EXISTS (SELECT 1 FROM person_items WHERE target = ?4 AND user_id = ?22 AND state = 'dismissed'))` : ''}
       RETURNING ${actionColumns(ctx)}`,
    ),
    bumpRev(db),
  ]);
  const ev = results[3]!.results[0] as ActionRow | undefined;
  if (!ev) {
    const view = viewOf(ctx, await getItem(ctx, target));
    if (!ctx.caller.owner && view?.row.state === 'done' && !view.mine) throw new HubError('forbidden', `Only ${agentName(ctx, view.row.holder_agent)}'s owner or the hub owner can reopen ${it.key}.`, { field: 'target' });
    throw new HubError('conflict', `Only done or dismissed items can be reopened; ${it.key} is ${step ? 'not done' : stateOf(view?.row ?? null, ctx.now)}.`, { field: 'target' });
  }
  return toActionView(ctx, ev);
}

/** Force-release a live hold (e.g. an agent crashed mid-task): the owner any, a teammate their own. Whoever claims next is told to verify first. */
export async function forceRelease(ctx: HubContext, target: string, step?: string): Promise<ActionView> {
  const db = ctx.env.DB;
  const it = intent(ctx, { target, step }, { state: 'released', event: 'released' });
  const { q } = it;
  const results = await db.batch([
    it.sql(q.HEAL),
    it.sql(
      `UPDATE ledger SET state = 'released', token = ?10, unverified = 1, expires_at = NULL, updated_at = ?6
        WHERE intent_key = ?1 AND state = 'in_progress' AND expires_at > ?6 AND ${q.mayManage('ledger')}`,
    ),
    it.sql(`UPDATE claims SET state = 'released', token = ?10, expires_at = NULL, updated_at = ?6 WHERE target = ?4 AND ?8 IS NULL AND ${HOLD} AND ${q.WON}`),
    it.sql(
      `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic, step${q.USER_COL})
       SELECT ?4, ?7, ?12, 'released', 'released from dashboard (was ' || COALESCE(l.holder_agent, '?') || ')', ?6,
              ${q.OWN_TOPIC}, ?8${q.USER_VAL}
         FROM ledger l WHERE l.intent_key = ?1 AND l.token = ?10
       RETURNING ${actionColumns(ctx)}`,
    ),
    bumpRev(db),
  ]);
  const ev = results[3]!.results[0] as ActionRow | undefined;
  if (!ev) throw new HubError('conflict', `${it.key} has no live hold ${ctx.caller.owner ? '' : 'of yours '}to release.`, { field: 'target' });
  return toActionView(ctx, ev);
}

/** Hard-delete one event (cleanup of test data). Lock state in `claims` is not changed. */
export async function deleteAction(ctx: HubContext, id: number): Promise<void> {
  const db = ctx.env.DB;
  const [res] = await db.batch([db.prepare(`DELETE FROM actions WHERE id = ?1`).bind(id), bumpRev(db)]);
  if (res!.meta.changes === 0) throw new HubError('not_found', `No action event #${id}.`, { field: 'id' });
}
