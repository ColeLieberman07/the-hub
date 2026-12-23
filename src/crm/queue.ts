/**
 * The write queue. A finished action is queued, waits for the owner's approval the
 * first time for its contact, then is sent; a failed send is retried with growing
 * delays. A lease stops two runs sending one write, and every send first asks the
 * CRM whether it already has it.
 */
import { CONNECTOR_TIMEOUT_MS, errorCode, type ConnectorItem } from '../core/connectors';
import { eventStatement, type EventActor, type NewEvent } from '../core/events';
import { shortId, token } from '../core/util';
import { ownerView } from '../core/visibility';
import type { Env } from '../env';
import { chooseRecord } from './recency';
import { crmSettings, crmState, mayCall, noteCall, WRITE_USAGE_LIMIT } from './store';
import type { CrmAdapter, CrmCall } from './types';

export interface WriteRow {
  id: number;
  connector: string;
  ref: string;
  target: string;
  contact: string;
  person: string;
  agent: string;
  topic: string | null;
  receipt: string;
  done_at: number;
  status: 'approval' | 'queued' | 'sending' | 'choose' | 'no_match' | 'written' | 'failed' | 'rejected' | 'cancelled';
  attempts: number;
  next_attempt_at: number;
  lease: string | null;
  lease_until: number;
  record_id: string | null;
  external_id: string | null;
  error_code: string | null;
  updated_at: number;
}

export const MAX_ATTEMPTS = 5;
/** Delay after the first, second, third and fourth failure. */
export const BACKOFF_MS = [5, 30, 120, 720].map((minutes) => minutes * 60_000);
export const LEASE_MS = 60_000;
/** Sends tried right after a request, and by each hourly run: a send takes 3 D1 queries of the 50 a request may make. */
export const DRAIN_NOW = 3;
export const DRAIN_HOURLY = 8;
/** One send: token, search, lookup and write. */
const SEND_TIMEOUT_MS = CONNECTOR_TIMEOUT_MS * 3;

/** Who an audit event is credited to: the person and agent whose action it was. */
export const actorFor = (env: Env, now: number, w: Pick<WriteRow, 'person' | 'agent'>): EventActor => ({ env, now, events: true, caller: { user: w.person, agent: w.agent } });

/** The audit keeps the item, the record's id and an error code: no address, name or token. */
export const writeEvent = (w: Pick<WriteRow, 'connector' | 'target' | 'topic'>, outcome: string, more: { record?: string | null; code?: string } = {}): NewEvent => ({
  kind: 'connector',
  outcome,
  subject: w.target,
  topic: w.topic,
  payload: { connector: w.connector, ...(more.record ? { record: more.record } : {}), ...(more.code ? { code: more.code } : {}) },
});

/**
 * Queue newly done items (already checked for privacy) that name a contact and have
 * a receipt. One batch, whatever their number. Returns the ids ready to send.
 */
export async function queueWrites(env: Env, adapter: CrmAdapter, now: number, items: ConnectorItem[]): Promise<number[]> {
  const eligible = items.filter((i) => i.contact && i.receipt?.trim());
  if (!eligible.length) return [];
  const settings = await crmSettings(env, adapter.name);
  if (!settings.enabled || !settings.write) return [];
  const rows = eligible.map((i) => ({ ref: shortId('hw', 12), item: i }));
  const results = await env.DB.batch<{ id: number; status: string }>(
    rows.map(({ ref, item }) =>
      env.DB.prepare(
        `INSERT INTO connector_writes (connector, ref, target, contact, person, agent, topic, receipt, done_at, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
           CASE WHEN EXISTS (SELECT 1 FROM connector_contacts c WHERE c.connector = ?1 AND c.contact = ?4 AND c.approved_at IS NOT NULL) THEN 'queued' ELSE 'approval' END, ?9)
         RETURNING id, status`,
      ).bind(adapter.name, ref, item.target, item.contact, item.person, item.agent, item.topic, item.receipt!.trim(), now),
    ),
  );
  await env.DB.batch(rows.map(({ item }) => eventStatement(actorFor(env, now, item), writeEvent({ connector: adapter.name, target: item.target, topic: item.topic }, 'write_queued'))));
  return results.flatMap((r) => (r.results[0]?.status === 'queued' ? [r.results[0].id] : []));
}

const DUE = `((status = 'queued' AND next_attempt_at <= ?2) OR (status = 'sending' AND lease_until <= ?2))`;

/** Send what is due: the given writes, or the oldest ones. Never throws. */
export async function drain(env: Env, adapter: CrmAdapter, team: boolean, options: { ids?: number[]; limit?: number } = {}): Promise<void> {
  const limit = options.limit ?? DRAIN_HOURLY;
  if (options.ids && !options.ids.length) return;
  try {
    const settings = await crmSettings(env, adapter.name);
    if (!settings.enabled || !settings.write || !adapter.configured(env)) return;
    const now = Date.now();
    const only = options.ids ? `AND id IN (SELECT value FROM json_each(?4))` : '';
    const stmt = env.DB.prepare(`SELECT id FROM connector_writes WHERE connector = ?1 AND ${DUE} ${only} ORDER BY id LIMIT ?3`);
    const { results } = await stmt.bind(adapter.name, now, limit, ...(options.ids ? [JSON.stringify(options.ids)] : [])).all<{ id: number }>();
    if (!results.length) return;
    // Checked before taking any write, so a paused or busy CRM costs no attempt.
    if (!mayCall(await crmState(env, adapter.name), now, WRITE_USAGE_LIMIT)) return;
    for (const { id } of results) if (!(await send(env, adapter, team, id))) break;
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'connector writes skipped', connector: adapter.name, code: errorCode(e) }));
  }
}

/** One write. False when the CRM is failing and the rest should wait. */
async function send(env: Env, adapter: CrmAdapter, team: boolean, id: number): Promise<boolean> {
  const now = Date.now();
  const lease = token();
  const w = await env.DB.prepare(
    `UPDATE connector_writes SET status = 'sending', lease = ?3, lease_until = ?4, attempts = attempts + 1, updated_at = ?2
      WHERE id = ?1 AND ${DUE}
      RETURNING *, (SELECT c.record_id FROM connector_contacts c WHERE c.connector = connector_writes.connector AND c.contact = connector_writes.contact) AS picked`,
  )
    .bind(id, now, lease, now + LEASE_MS)
    .first<WriteRow & { picked: string | null }>();
  if (!w) return true; // another run has it

  /** Only the holder of the lease may settle the write. */
  const settle = (status: WriteRow['status'], set: { record?: string | null; external?: string; code?: string; next?: number }) =>
    env.DB.prepare(
      `UPDATE connector_writes SET status = ?3, record_id = COALESCE(?4, record_id), external_id = COALESCE(?5, external_id), error_code = ?6,
         next_attempt_at = ?7, lease = NULL, lease_until = 0, updated_at = ?8 WHERE id = ?1 AND lease = ?2`,
    ).bind(id, lease, status, set.record ?? null, set.external ?? null, set.code ?? null, set.next ?? 0, Date.now());
  const actor = actorFor(env, now, w);
  const event = (outcome: string, more: { record?: string | null; code?: string } = {}) => eventStatement(actor, writeEvent(w, outcome, more));

  // Privacy is asked again now: the topic may have been unshared since it was queued.
  const view = await ownerView({ env, team }, w.person, w.target, w.topic);
  if (!view.visible) {
    await env.DB.batch([settle('cancelled', { code: 'private' }), env.DB.prepare(`UPDATE connector_writes SET contact = '', receipt = '' WHERE id = ?1`).bind(id)]);
    return true;
  }

  const call: CrmCall = { env, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) };
  try {
    let record: string | null = null;
    let external = await adapter.findWritten(call, w.ref);
    if (!external) {
      const records = await adapter.find(call, w.contact);
      const to = chooseRecord(records, w.picked);
      if (!to) {
        const status = records.length ? 'choose' : 'no_match';
        await env.DB.batch([settle(status, {}), event(`write_${status}`), noteCall(env, adapter.name, now, true, call.usage)]);
        return true;
      }
      record = to.id;
      external = await adapter.write(call, to, { ref: w.ref, target: w.target, person: w.person, agent: w.agent, doneAt: w.done_at, receipt: w.receipt });
    }
    await env.DB.batch([settle('written', { record, external }), event('written', { record }), noteCall(env, adapter.name, now, true, call.usage)]);
    return true;
  } catch (e) {
    const code = errorCode(e);
    console.warn(JSON.stringify({ level: 'warn', msg: 'connector write failed', connector: adapter.name, code }));
    const last = w.attempts >= MAX_ATTEMPTS;
    await env.DB.batch([
      settle(last ? 'failed' : 'queued', { code, next: last ? 0 : Date.now() + BACKOFF_MS[w.attempts - 1]! }),
      event('write_failed', { code }),
      noteCall(env, adapter.name, Date.now(), false, call.usage),
    ]);
    return false;
  }
}
