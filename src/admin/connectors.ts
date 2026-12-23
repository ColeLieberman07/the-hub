/** The owner's view of the CRM connectors: switches, connection test and the write queue. */
import { Hono } from 'hono';
import { crmConnectors, crmNamed } from '../crm';
import { actorFor, drain, DRAIN_NOW, writeEvent, type WriteRow } from '../crm/queue';
import { crmSettings, crmState, noteCall } from '../crm/store';
import type { CrmAdapter, CrmCall, CrmRecord } from '../crm/types';
import { errorCode } from '../core/connectors';
import { HubError } from '../core/errors';
import { eventStatement, recordEvent } from '../core/events';
import { putSetting } from '../core/settings';
import { iso } from '../core/util';
import { ownerViews } from '../core/visibility';
import { OWNER } from '../core/team';
import type { Env, HubContext } from '../env';
import { requireOwner } from './access';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext; adapter: CrmAdapter } };

export const connectorsAdmin = new Hono<AdminEnv>();
connectorsAdmin.use('*', requireOwner);

/** Empty before migration 0011, so the dashboard shows nothing. */
connectorsAdmin.get('/', (c) => c.json({ ok: true, connectors: c.get('ctx').crm ? crmConnectors.map((x) => ({ name: x.name, label: x.label })) : [] }));

connectorsAdmin.use('/:name/*', async (c, next) => {
  if (!c.get('ctx').crm) throw new HubError('not_configured', 'CRM connectors need database migration 0011.', { hint: 'Run: npm run db:migrate' });
  const found = crmNamed(c.req.param('name') ?? '');
  if (!found) throw new HubError('not_found', 'No such connector.');
  c.set('adapter', found.adapter);
  await next();
});

const OPEN = ['approval', 'queued', 'sending', 'choose', 'no_match', 'failed'];

/**
 * Writes and approved contacts a teammate has since made private are not shown, and
 * those still waiting are cancelled: their address leaves the queue.
 */
async function visibleOnly<T extends { person: string; target: string; topic: string | null }>(ctx: HubContext, rows: T[]): Promise<{ shown: T[]; hidden: T[] }> {
  const theirs = rows.filter((r) => r.person !== OWNER);
  const views = await ownerViews(ctx, theirs);
  const hidden = new Set(theirs.filter((_, i) => !views[i]!.visible));
  return { shown: rows.filter((r) => !hidden.has(r)), hidden: [...hidden] };
}

const cancel = (ctx: HubContext, ids: number[]) =>
  ctx.env.DB.prepare(
    `UPDATE connector_writes SET status = 'cancelled', error_code = 'private', contact = '', receipt = '', updated_at = ?2
      WHERE id IN (SELECT value FROM json_each(?1)) AND status IN (SELECT value FROM json_each(?3))`,
  ).bind(JSON.stringify(ids), ctx.now, JSON.stringify(OPEN.filter((s) => s !== 'sending')));

async function overview(ctx: HubContext, adapter: CrmAdapter) {
  const { env, now } = ctx;
  const [settings, state, writes, approved] = await Promise.all([
    crmSettings(env, adapter.name),
    crmState(env, adapter.name),
    env.DB.prepare(
      `SELECT * FROM (SELECT * FROM connector_writes WHERE connector = ?1 AND status IN (SELECT value FROM json_each(?2)) ORDER BY id DESC LIMIT 100)
       UNION ALL SELECT * FROM (SELECT * FROM connector_writes WHERE connector = ?1 AND status = 'written' ORDER BY updated_at DESC LIMIT 10)`,
    )
      .bind(adapter.name, JSON.stringify(OPEN))
      .all<WriteRow>(),
    env.DB.prepare(
      `SELECT c.contact, c.approved_at, w.person, w.target, w.topic FROM connector_contacts c
         JOIN connector_writes w ON w.connector = c.connector AND w.contact = c.contact
        WHERE c.connector = ?1 AND c.approved_at IS NOT NULL GROUP BY c.contact, w.person, w.target ORDER BY c.approved_at DESC LIMIT 200`,
    )
      .bind(adapter.name)
      .all<{ contact: string; approved_at: number; person: string; target: string; topic: string | null }>(),
  ]);
  const { shown, hidden } = await visibleOnly(ctx, writes.results);
  if (hidden.length) await cancel(ctx, hidden.map((w) => w.id)).run();
  const contacts = new Map((await visibleOnly(ctx, approved.results)).shown.map((r) => [r.contact, r.approved_at]));
  return {
    name: adapter.name,
    label: adapter.label,
    configured: adapter.configured(env),
    enabled: settings.enabled,
    write: settings.write,
    recent_days: settings.recentDays,
    usage: state.api_max ? { used: state.api_used, max: state.api_max, at: iso(state.api_at) } : null,
    paused_until: state.open_until > now ? iso(state.open_until) : null,
    writes: shown.map((w) => ({
      id: w.id,
      status: w.status,
      target: w.target,
      contact: w.contact,
      person: w.person,
      agent: w.agent,
      done_at: iso(w.done_at),
      receipt: w.receipt,
      attempts: w.attempts,
      error_code: w.error_code,
      record_id: w.record_id,
    })),
    approved: [...contacts].map(([contact, at]) => ({ contact, approved_at: iso(at) })),
  };
}

const answer = async (ctx: HubContext, adapter: CrmAdapter) => ({ ok: true, ...(await overview(ctx, adapter)) });

connectorsAdmin.get('/:name/overview', async (c) => c.json(await answer(c.get('ctx'), c.get('adapter'))));

/** { enabled?, write?, recent_days? } */
connectorsAdmin.put('/:name/settings', async (c) => {
  const ctx = c.get('ctx');
  const { name } = c.get('adapter');
  const b = (await c.req.json().catch(() => null)) as { enabled?: unknown; write?: unknown; recent_days?: unknown } | null;
  const flag = (v: unknown) => v === undefined || typeof v === 'boolean';
  const days = b?.recent_days;
  if (!b || !flag(b.enabled) || !flag(b.write) || !(days === undefined || (typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 365))) {
    throw new HubError('validation_error', 'enabled and write are true or false; recent_days is 1-365.', { example: { enabled: true, write: false, recent_days: 14 } });
  }
  if (b.enabled !== undefined) await putSetting(ctx, `connector.${name}`, b.enabled);
  if (b.write !== undefined) await putSetting(ctx, `connector.${name}.write`, b.write);
  if (days !== undefined) await putSetting(ctx, `connector.${name}.recent_days`, days);
  return c.json(await answer(ctx, c.get('adapter')));
});

/** Signs in and reads which org it is. Changes nothing in the CRM. */
connectorsAdmin.post('/:name/test', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  if (!adapter.configured(ctx.env)) return c.json({ ok: true, connected: false, code: 'not_set_up' });
  const call: CrmCall = { env: ctx.env, signal: AbortSignal.timeout(5000) };
  try {
    const org = await adapter.check(call);
    await noteCall(ctx.env, adapter.name, ctx.now, true, call.usage).run();
    return c.json({ ok: true, connected: true, org_type: org.orgType });
  } catch (e) {
    await noteCall(ctx.env, adapter.name, ctx.now, false, call.usage).run();
    return c.json({ ok: true, connected: false, code: errorCode(e) });
  }
});

/** The write named in the path, if it is in one of these states and may still be seen. */
async function writeIn(ctx: HubContext, adapter: CrmAdapter, raw: string, states: WriteRow['status'][]): Promise<WriteRow> {
  const w = await ctx.env.DB.prepare(`SELECT * FROM connector_writes WHERE id = ?1 AND connector = ?2`).bind(Number(raw) || 0, adapter.name).first<WriteRow>();
  if (w && (await visibleOnly(ctx, [w])).hidden.length) {
    await cancel(ctx, [w.id]).run();
    throw new HubError('not_found', 'That item is private now, so its write was cancelled.');
  }
  if (!w) throw new HubError('not_found', 'No such write.');
  if (!states.includes(w.status)) throw new HubError('conflict', `That write is ${w.status.replace('_', ' ')} now. Reload.`);
  return w;
}

/** Send a few now; the hourly run takes the rest. */
const sendSoon = (ctx: HubContext, adapter: CrmAdapter, ids: number[]) => ctx.waitUntil(drain(ctx.env, adapter, ctx.team, { ids: ids.slice(0, DRAIN_NOW), limit: DRAIN_NOW }));

type Moved = Pick<WriteRow, 'id' | 'target' | 'topic' | 'person' | 'agent'>;
const MOVED = 'RETURNING id, target, topic, person, agent';

/** One event per write the owner moved, credited to whoever did the action. */
async function record(ctx: HubContext, adapter: CrmAdapter, outcome: string, rows: Moved[]): Promise<void> {
  if (rows.length) await ctx.env.DB.batch(rows.map((w) => eventStatement(actorFor(ctx.env, ctx.now, w), writeEvent({ connector: adapter.name, target: w.target, topic: w.topic }, outcome))));
}

/** Approves the contact: this write, the others waiting for it and later ones are sent without asking. */
connectorsAdmin.post('/:name/writes/:id/approve', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const w = await writeIn(ctx, adapter, c.req.param('id'), ['approval']);
  const [, moved] = await ctx.env.DB.batch<Moved>([
    ctx.env.DB.prepare(
      `INSERT INTO connector_contacts (connector, contact, approved_at, updated_at) VALUES (?1, ?2, ?3, ?3)
       ON CONFLICT(connector, contact) DO UPDATE SET approved_at = ?3, updated_at = ?3`,
    ).bind(adapter.name, w.contact, ctx.now),
    ctx.env.DB.prepare(`UPDATE connector_writes SET status = 'queued', next_attempt_at = 0, updated_at = ?3 WHERE connector = ?1 AND contact = ?2 AND status = 'approval' ${MOVED}`).bind(adapter.name, w.contact, ctx.now),
  ]);
  await record(ctx, adapter, 'write_approved', moved!.results);
  sendSoon(ctx, adapter, moved!.results.map((r) => r.id));
  return c.json(await answer(ctx, adapter));
});

connectorsAdmin.post('/:name/writes/:id/reject', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const w = await writeIn(ctx, adapter, c.req.param('id'), ['approval', 'choose', 'no_match', 'failed', 'queued']);
  const { results } = await ctx.env.DB.prepare(`UPDATE connector_writes SET status = 'rejected', updated_at = ?3 WHERE id = ?1 AND status = ?2 ${MOVED}`).bind(w.id, w.status, ctx.now).all<Moved>();
  await record(ctx, adapter, 'write_rejected', results);
  return c.json(await answer(ctx, adapter));
});

connectorsAdmin.post('/:name/writes/:id/retry', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const w = await writeIn(ctx, adapter, c.req.param('id'), ['failed', 'no_match']);
  const { results } = await ctx.env.DB.prepare(
    `UPDATE connector_writes SET attempts = 0, next_attempt_at = 0, error_code = NULL, updated_at = ?3,
       status = CASE WHEN EXISTS (SELECT 1 FROM connector_contacts c WHERE c.connector = connector_writes.connector AND c.contact = connector_writes.contact AND c.approved_at IS NOT NULL) THEN 'queued' ELSE 'approval' END
     WHERE id = ?1 AND status = ?2 ${MOVED}`,
  )
    .bind(w.id, w.status, ctx.now)
    .all<Moved>();
  await record(ctx, adapter, 'write_queued', results);
  sendSoon(ctx, adapter, results.map((r) => r.id));
  return c.json(await answer(ctx, adapter));
});

/** The records matching a write's contact, asked of the CRM now: none of it is stored. */
async function matches(ctx: HubContext, adapter: CrmAdapter, w: WriteRow): Promise<CrmRecord[]> {
  const call: CrmCall = { env: ctx.env, signal: AbortSignal.timeout(5000) };
  try {
    const records = await adapter.find(call, w.contact);
    await noteCall(ctx.env, adapter.name, ctx.now, true, call.usage).run();
    return records;
  } catch (e) {
    await noteCall(ctx.env, adapter.name, ctx.now, false, call.usage).run();
    throw new HubError('upstream_error', `${adapter.label} did not answer (${errorCode(e)}).`, { hint: 'Try again in a few minutes.' });
  }
}

connectorsAdmin.get('/:name/writes/:id/matches', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const records = await matches(ctx, adapter, await writeIn(ctx, adapter, c.req.param('id'), ['choose']));
  return c.json({ ok: true, records: records.map(({ id, type, name, owner, status }) => ({ id, type, name, owner, status })) });
});

/** { record_id }: which record this contact's writes go to from now on. */
connectorsAdmin.post('/:name/writes/:id/pick', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const b = (await c.req.json().catch(() => null)) as { record_id?: unknown } | null;
  const w = await writeIn(ctx, adapter, c.req.param('id'), ['choose']);
  if (!(await matches(ctx, adapter, w)).some((r) => r.id === b?.record_id)) throw new HubError('validation_error', 'record_id must be one of the matching records.', { field: 'record_id' });
  const [, moved] = await ctx.env.DB.batch<Moved>([
    ctx.env.DB.prepare(`UPDATE connector_contacts SET record_id = ?3, updated_at = ?4 WHERE connector = ?1 AND contact = ?2`).bind(adapter.name, w.contact, b!.record_id as string, ctx.now),
    ctx.env.DB.prepare(`UPDATE connector_writes SET status = 'queued', attempts = 0, next_attempt_at = 0, updated_at = ?3 WHERE connector = ?1 AND contact = ?2 AND status = 'choose' ${MOVED}`).bind(adapter.name, w.contact, ctx.now),
  ]);
  sendSoon(ctx, adapter, moved!.results.map((r) => r.id));
  return c.json(await answer(ctx, adapter));
});

/** { contact }: ask again before the next write for this person; anything unsent waits. */
connectorsAdmin.post('/:name/revoke', async (c) => {
  const ctx = c.get('ctx');
  const adapter = c.get('adapter');
  const b = (await c.req.json().catch(() => null)) as { contact?: unknown } | null;
  if (typeof b?.contact !== 'string' || !b.contact) throw new HubError('validation_error', 'contact is required.', { field: 'contact' });
  const [revoked] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(`UPDATE connector_contacts SET approved_at = NULL, updated_at = ?3 WHERE connector = ?1 AND contact = ?2 AND approved_at IS NOT NULL RETURNING 1`).bind(adapter.name, b.contact, ctx.now),
    ctx.env.DB.prepare(`UPDATE connector_writes SET status = 'approval', updated_at = ?3 WHERE connector = ?1 AND contact = ?2 AND status IN ('queued', 'choose')`).bind(adapter.name, b.contact, ctx.now),
  ]);
  if (revoked!.results.length) await recordEvent(ctx, { kind: 'connector', outcome: 'approval_revoked', payload: { connector: adapter.name } });
  return c.json(await answer(ctx, adapter));
});
