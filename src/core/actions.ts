import type { Caller, HubContext } from '../env';
import { HubError } from './errors';
import { bumpRev, iso, normalizeTopic, relative, token } from './util';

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
}

export interface ActionView {
  id: number;
  target: string;
  agent: string;
  status: Status;
  note: string | null;
  created_at: string;
  claim_expires_at: string | null;
  url: string | null;
  topic: string | null;
}

export function toActionView(r: ActionRow): ActionView {
  return {
    id: r.id,
    target: r.target,
    agent: r.agent,
    status: r.status,
    note: r.note,
    created_at: iso(r.created_at)!,
    claim_expires_at: iso(r.claim_expires_at),
    url: r.url ?? null,
    topic: r.topic ?? null,
  };
}

export const ACTION_COLUMNS = 'id, target, agent, source_key, status, note, created_at, claim_expires_at, url, topic';

export function stateOf(claim: ClaimRow | null, now: number): TargetState {
  if (!claim) return 'free';
  if (claim.state === 'claimed' || claim.state === 'in_progress') return (claim.expires_at ?? 0) > now ? claim.state : 'expired';
  return claim.state;
}

/** A live hold (claimed or in_progress) blocks every other agent. */
function isLive(claim: ClaimRow | null, now: number): boolean {
  const s = stateOf(claim, now);
  return s === 'claimed' || s === 'in_progress';
}

async function getClaim(db: D1Database, target: string): Promise<ClaimRow | null> {
  return db.prepare(`SELECT * FROM claims WHERE target = ?1`).bind(target).first<ClaimRow>();
}

export async function targetHistory(db: D1Database, target: string, limit = 50): Promise<ActionRow[]> {
  const { results } = await db
    .prepare(`SELECT ${ACTION_COLUMNS} FROM actions WHERE target = ?1 ORDER BY id DESC LIMIT ?2`)
    .bind(target, limit)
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
}

function adviceFor(state: TargetState, claim: ClaimRow | null, caller: Caller, now: number): string {
  const who = claim?.holder_agent ?? 'another agent';
  switch (state) {
    case 'free':
      return 'No agent has recorded this item. It is new: you may present it, and claim it before acting on it.';
    case 'expired':
      return `A hold by ${who} expired ${relative(claim!.expires_at!, now)} without an outcome. You may claim it.`;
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
  const db = ctx.env.DB;
  const [claim, history] = await Promise.all([getClaim(db, target), targetHistory(db, target, 20)]);
  const state = stateOf(claim, ctx.now);
  const held = state === 'claimed' || state === 'in_progress';
  const canClaim = state !== 'done' && (!held || claim!.holder_agent === ctx.caller.agent);
  return {
    target,
    state,
    can_claim: canClaim,
    holder: claim?.holder_agent ?? null,
    topic: claim?.topic ?? null,
    expires_at: held ? iso(claim!.expires_at) : null,
    updated_at: iso(claim?.updated_at),
    advice: adviceFor(state, claim, ctx.caller, ctx.now),
    history: history.map(toActionView),
  };
}

// ── claim ───────────────────────────────────────────────────────────────────

export interface ClaimInput {
  target: string;
  ttl_minutes?: number;
  note?: string;
  topic?: string;
  url?: string | null;
  url_key?: string | null;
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
}

/**
 * Atomic claim. The whole decision is one conditional UPSERT on the claims row:
 * it only overwrites when the target is free (no row, released, failed,
 * reopened, expired) or already held by the same agent (renewal). D1 runs a
 * batch as a single serialized transaction, so of two simultaneous claims
 * exactly one write matches; the event insert then reads the row's token to
 * record 'claimed' or 'refused' in the same transaction.
 */
export async function claim(ctx: HubContext, input: ClaimInput): Promise<ClaimResult> {
  const { env, caller, now } = ctx;
  const db = env.DB;
  const ttl = input.ttl_minutes ?? DEFAULT_TTL_MINUTES;
  const expires = now + ttl * 60_000;
  const tok = token();
  const note = input.note?.trim() || null;
  const topic = input.topic ? normalizeTopic(input.topic) || null : null;

  const results = await db.batch([
    // 0: prior state (read inside the transaction, for reporting only)
    db.prepare(`SELECT * FROM claims WHERE target = ?1`).bind(input.target),
    // 1: the conditional write that decides the winner
    db
      .prepare(
        `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic)
         VALUES (?1, 'claimed', ?2, ?3, ?4, ?5, ?6, ?5, ?7)
         ON CONFLICT(target) DO UPDATE SET
           state = 'claimed', holder_agent = excluded.holder_agent, holder_key = excluded.holder_key,
           token = excluded.token, expires_at = excluded.expires_at, updated_at = excluded.updated_at,
           topic = COALESCE(excluded.topic, claims.topic),
           claimed_at = CASE WHEN claims.${HOLD} AND claims.holder_agent = excluded.holder_agent AND claims.expires_at > ?5
                             THEN claims.claimed_at ELSE excluded.claimed_at END
         WHERE claims.state IN ('found', 'shortlisted', 'dismissed', 'released', 'failed', 'reopened')
            OR (claims.${HOLD} AND (claims.expires_at <= ?5 OR claims.holder_agent = excluded.holder_agent))`,
      )
      .bind(input.target, caller.agent, caller.keyId, tok, now, expires, topic),
    // 2: the event, claimed or refused, decided by whether our token won
    db
      .prepare(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic)
         SELECT ?1, ?2, ?3,
                CASE WHEN c.token = ?4 THEN 'claimed' ELSE 'refused' END,
                CASE WHEN c.token = ?4 THEN ?7
                     WHEN c.state = 'done' THEN 'blocked: already done by ' || COALESCE(c.holder_agent, 'unknown')
                     ELSE 'blocked: held by ' || COALESCE(c.holder_agent, 'unknown') END,
                ?5,
                CASE WHEN c.token = ?4 THEN ?6 ELSE NULL END,
                ?8, ?9, c.topic
           FROM claims c WHERE c.target = ?1
         RETURNING ${ACTION_COLUMNS}`,
      )
      .bind(input.target, caller.agent, caller.keyId, tok, now, expires, note, input.url ?? null, input.url_key ?? null),
    // 3: current state after the write
    db.prepare(`SELECT * FROM claims WHERE target = ?1`).bind(input.target),
    bumpRev(db),
  ]);

  const prior = (results[0]!.results[0] as ClaimRow | undefined) ?? null;
  const event = results[2]!.results[0] as ActionRow | undefined;
  const current = results[3]!.results[0] as ClaimRow | undefined;
  if (!event || !current) throw new Error('claim batch returned no event');

  if (event.status === 'claimed') {
    const renewed = isLive(prior, now) && prior!.holder_agent === caller.agent;
    const priorState = stateOf(prior, now);
    const result: ClaimResult = {
      claimed: true,
      status: 'claimed',
      target: input.target,
      renewed,
      expires_at: iso(expires),
      event_id: event.id,
      advice: `You hold ${input.target} until ${iso(expires)}. Do the work, then call log with done or failed (or released if you stop).`,
    };
    if (priorState === 'expired' && prior!.holder_agent && prior!.holder_agent !== caller.agent) result.took_over_from = prior!.holder_agent;
    return result;
  }

  const reason = current.state === 'done' ? 'done' : 'held';
  return {
    claimed: false,
    status: 'refused',
    target: input.target,
    renewed: false,
    expires_at: null,
    reason,
    held_by: current.holder_agent,
    held_until: reason === 'held' ? iso(current.expires_at) : null,
    event_id: event.id,
    advice:
      reason === 'done'
        ? `STOP: ${current.holder_agent ?? 'another agent'} already completed ${input.target}. Do not do it again.`
        : `STOP: ${current.holder_agent ?? 'another agent'} is working on ${input.target} until ${iso(current.expires_at)}. Do not act on it.`,
  };
}

// ── log ─────────────────────────────────────────────────────────────────────

export interface LogInput {
  target: string;
  status: LogStatus;
  note?: string;
  topic?: string;
  /** in_progress only: how long the hold lasts. */
  ttl_minutes?: number;
  url?: string | null;
  url_key?: string | null;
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
  expires_at?: string;
  warnings: Array<{ code: string; message: string }>;
}

/**
 * Record a stage or outcome. Works whether or not the caller claimed first: for
 * done/failed on a free item the implicit claim and the outcome are written in
 * the same transaction. Blocks: a live hold by a different agent, and moving a
 * done item back to an earlier stage. released requires the caller's own hold.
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

/** Prior claim row plus the note of the latest event in its current stage. */
const PRIOR = `SELECT c.*, (SELECT a.note FROM actions a WHERE a.target = c.target AND a.status = c.state ORDER BY a.id DESC LIMIT 1) AS last_note
                 FROM claims c WHERE c.target = ?1`;

/** The statements for one log write, and how to read their results. No I/O. */
function planLog(ctx: HubContext, input: LogInput): { stmts: D1PreparedStatement[]; finish(results: D1Result[]): LogResult | HubError } {
  const { env, caller, now } = ctx;
  const db = env.DB;
  const tok = token();
  const note = input.note?.trim() || null;
  const topic = input.topic ? normalizeTopic(input.topic) || null : null;
  const expires = input.status === 'in_progress' ? now + (input.ttl_minutes ?? DEFAULT_IN_PROGRESS_MINUTES) * 60_000 : null;

  if (input.status === 'released') {
    return {
      stmts: [
        db.prepare(`SELECT * FROM claims WHERE target = ?1`).bind(input.target),
        db
          .prepare(
            `UPDATE claims SET state = 'released', token = ?2, expires_at = NULL, updated_at = ?3
              WHERE target = ?1 AND ${HOLD} AND expires_at > ?3 AND holder_agent = ?4`,
          )
          .bind(input.target, tok, now, caller.agent),
        db
          .prepare(
            `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic)
             SELECT ?1, ?2, ?3, 'released', ?4, ?5, topic FROM claims WHERE target = ?1 AND token = ?6
             RETURNING ${ACTION_COLUMNS}`,
          )
          .bind(input.target, caller.agent, caller.keyId, note, now, tok),
      ],
      finish(results) {
        const prior = (results[0]!.results[0] as ClaimRow | undefined) ?? null;
        const event = results[2]!.results[0] as ActionRow | undefined;
        if (!event) {
          const live = isLive(prior, now);
          return new HubError('not_holder', live ? `${input.target} is held by ${prior!.holder_agent}, not you; you can't release it.` : `You have no live claim on ${input.target}, so there is nothing to release.`, {
            field: 'target',
            hint: live ? 'Only the agent holding a claim can release it. Wait for it to finish or expire.' : 'Release is only for giving up a hold you have. To record a stage or outcome, use found, shortlisted, done, failed or dismissed.',
            details: { state: stateOf(prior, now), holder: prior?.holder_agent ?? null },
          });
        }
        return { logged: true, target: input.target, status: 'released', state: 'released', event_id: event.id, auto_claimed: false, warnings: [] };
      },
    };
  }

  const stmts = [
    // 0: prior state
    db.prepare(PRIOR).bind(input.target),
    // 1: implicit claim event for attempts (done/failed), only when nobody holds the item
    db
      .prepare(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic)
         SELECT ?1, ?2, ?3, 'claimed', 'auto-claimed by log', ?4, NULL, ?5, ?6, COALESCE(?8, (SELECT topic FROM claims WHERE target = ?1))
          WHERE ?7 = 1
            AND NOT EXISTS (SELECT 1 FROM claims WHERE target = ?1 AND ${HOLD} AND expires_at > ?4)
            AND NOT EXISTS (SELECT 1 FROM claims WHERE target = ?1 AND state = 'done')`,
      )
      .bind(input.target, caller.agent, caller.keyId, now, input.url ?? null, input.url_key ?? null, STAGE_ONLY.includes(input.status) || input.status === 'in_progress' ? 0 : 1, topic),
    // 2: stage write; blocked by a live hold of someone else, or by moving a done item backwards
    db
      .prepare(
        `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?6, ?8)
         ON CONFLICT(target) DO UPDATE SET
           state        = CASE WHEN ${KEEP} THEN claims.state ELSE excluded.state END,
           holder_agent = CASE WHEN ${KEEP} THEN claims.holder_agent ELSE excluded.holder_agent END,
           holder_key   = CASE WHEN ${KEEP} THEN claims.holder_key ELSE excluded.holder_key END,
           updated_at   = CASE WHEN ${KEEP} THEN claims.updated_at ELSE excluded.updated_at END,
           token = excluded.token, expires_at = excluded.expires_at,
           topic = COALESCE(excluded.topic, claims.topic),
           claimed_at = CASE WHEN claims.${HOLD} AND claims.expires_at > ?6 THEN claims.claimed_at ELSE excluded.claimed_at END
         WHERE NOT (claims.${HOLD} AND claims.expires_at > ?6 AND claims.holder_agent <> excluded.holder_agent)
           AND NOT (claims.state = 'done' AND excluded.state = 'in_progress')`,
      )
      .bind(input.target, input.status, caller.agent, caller.keyId, tok, now, expires, topic),
    // 3: the event, only if our write won
    db
      .prepare(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?10, ?8, ?9, topic FROM claims WHERE target = ?1 AND token = ?7
         RETURNING ${ACTION_COLUMNS}`,
      )
      .bind(input.target, caller.agent, caller.keyId, input.status, note, now, tok, input.url ?? null, input.url_key ?? null, expires),
  ];

  return {
    stmts,
    finish(results) {
      const priorRow = (results[0]!.results[0] as (ClaimRow & { last_note: string | null }) | undefined) ?? null;
      const prior: ClaimRow | null = priorRow;
      const autoClaimed = results[1]!.meta.changes > 0;
      const event = results[3]!.results[0] as ActionRow | undefined;
      if (!event) {
        if (prior?.state === 'done' && input.status === 'in_progress') {
          return new HubError('conflict', `${input.target} was already done by ${prior.holder_agent ?? 'another agent'} ${relative(prior.updated_at, now)}; it can't move back to ${input.status}.`, {
            field: 'status',
            hint: 'Do not present done items as new. Only the hub owner can reopen a done item (dashboard).',
            details: { state: 'done', by: prior.holder_agent ?? null, at: iso(prior.updated_at) },
          });
        }
        return new HubError('claim_held', `${prior?.holder_agent ?? 'Another agent'} is working on ${input.target}; your ${input.status} was not recorded.`, {
          field: 'target',
          hint: `Don't work on items another agent holds. Call check("${input.target}") to see who holds it and until when.`,
          details: { holder: prior?.holder_agent ?? null, expires_at: iso(prior?.expires_at) },
        });
      }

      const warnings: LogResult['warnings'] = [];
      let alreadyFound: LogResult['already_found'];
      // A duplicate: presenting as new (found) something any agent already recorded, or completing it twice.
      const priorState = stateOf(prior, now);
      const duplicate =
        prior &&
        ((input.status === 'found' && ['found', 'shortlisted', 'in_progress', 'done', 'dismissed'].includes(priorState)) ||
          (priorState === 'done' && ['found', 'shortlisted', 'dismissed', 'done'].includes(input.status)));
      if (duplicate) {
        const by = prior.holder_agent ?? 'another agent';
        const ago = relative(prior.updated_at, now);
        const stage = prior.state;
        alreadyFound = { by, stage, at: iso(prior.updated_at)!, ago, note: priorRow!.last_note ?? null };
        const verb =
          (stage === 'done' || stage === 'found') && (input.status === 'found' || input.status === 'done') ? 'found' : stage === 'in_progress' ? 'in progress' : stage;
        warnings.push({
          code: 'already_found',
          message: `already ${verb} by ${by} ${ago}. This duplicates an existing item: do not present it as new, and call briefing BEFORE choosing items next time.`,
        });
      } else if (autoClaimed) {
        warnings.push({ code: 'no_prior_claim', message: 'Recorded with an automatic claim. Next time call claim before an irreversible action, so other agents know you are on it.' });
      }

      const state = prior && keepsState(prior.state, input.status) ? (prior.state as LogStatus) : input.status;
      const result: LogResult = { logged: true, target: input.target, status: input.status, state, event_id: event.id, auto_claimed: autoClaimed, warnings };
      if (alreadyFound) result.already_found = alreadyFound;
      if (expires) result.expires_at = iso(expires)!;
      return result;
    },
  };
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
    params.push(input.agent.toLowerCase());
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
  params.push(input.limit ?? 20);
  const { results } = await ctx.env.DB.prepare(
    `SELECT ${ACTION_COLUMNS} FROM actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?${params.length}`,
  )
    .bind(...params)
    .all<ActionRow>();
  return { actions: results.map(toActionView) };
}

export async function openClaims(db: D1Database, now: number): Promise<ClaimRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM claims WHERE ${HOLD} AND expires_at > ?1 ORDER BY expires_at ASC LIMIT 100`)
    .bind(now)
    .all<ClaimRow>();
  return results;
}

// ── admin-only operations (dashboard) ───────────────────────────────────────

/** Set a done or dismissed item back to free and record a 'reopened' event (e.g. a recurring task, next cycle). */
export async function reopen(ctx: HubContext, target: string, note?: string): Promise<ActionView> {
  const db = ctx.env.DB;
  const tok = token();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE claims SET state = 'reopened', holder_agent = NULL, holder_key = NULL, token = ?2,
                claimed_at = NULL, expires_at = NULL, updated_at = ?3
          WHERE target = ?1 AND state IN ('done', 'dismissed')`,
      )
      .bind(target, tok, ctx.now),
    db
      .prepare(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic)
         SELECT ?1, ?2, ?3, 'reopened', ?4, ?5, topic FROM claims WHERE target = ?1 AND token = ?6
         RETURNING ${ACTION_COLUMNS}`,
      )
      .bind(target, ctx.caller.agent, ctx.caller.keyId, note?.trim() || 'reopened from dashboard', ctx.now, tok),
    bumpRev(db),
  ]);
  const event = results[1]!.results[0] as ActionRow | undefined;
  if (!event) {
    const claim = await getClaim(db, target);
    throw new HubError('conflict', `Only done or dismissed items can be reopened; ${target} is ${stateOf(claim, ctx.now)}.`, { field: 'target' });
  }
  return toActionView(event);
}

/** Force-release a live hold (e.g. an agent crashed mid-task). */
export async function forceRelease(ctx: HubContext, target: string): Promise<ActionView> {
  const db = ctx.env.DB;
  const tok = token();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE claims SET state = 'released', token = ?2, expires_at = NULL, updated_at = ?3
          WHERE target = ?1 AND ${HOLD} AND expires_at > ?3`,
      )
      .bind(target, tok, ctx.now),
    db
      .prepare(
        `INSERT INTO actions (target, agent, source_key, status, note, created_at, topic)
         SELECT ?1, ?2, ?3, 'released', 'released from dashboard (was ' || COALESCE(holder_agent, '?') || ')', ?4, topic
           FROM claims WHERE target = ?1 AND token = ?5
         RETURNING ${ACTION_COLUMNS}`,
      )
      .bind(target, ctx.caller.agent, ctx.caller.keyId, ctx.now, tok),
    bumpRev(db),
  ]);
  const event = results[1]!.results[0] as ActionRow | undefined;
  if (!event) throw new HubError('conflict', `${target} has no live hold to release.`, { field: 'target' });
  return toActionView(event);
}

/** Hard-delete one event (cleanup of test data). Lock state in `claims` is not changed. */
export async function deleteAction(ctx: HubContext, id: number): Promise<void> {
  const db = ctx.env.DB;
  const [res] = await db.batch([db.prepare(`DELETE FROM actions WHERE id = ?1`).bind(id), bumpRev(db)]);
  if (res!.meta.changes === 0) throw new HubError('not_found', `No action event #${id}.`, { field: 'id' });
}
