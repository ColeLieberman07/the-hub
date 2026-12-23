import { Hono } from 'hono';
import { requireOwner } from './access';
import { auditAdmin } from './audit';
import { summaryAdmin } from './summary';
import { connectorsAdmin } from './connectors';
import { agentsAdmin } from './agents';
import { teamAdmin } from './team';
import { emailAdmin } from '../email/routes';
import { importEnvKeys } from '../auth/keys';
import { actionColumns, check, deleteAction, forceRelease, openClaims, reopen, targetHistory, toActionView, type ActionRow } from '../core/actions';
import { HubError } from '../core/errors';
import { listEntries } from '../core/audit';
import { recordEvent } from '../core/events';
import { DUPLICATE } from '../core/ledger';
import { andVisible, forget, memoryChain, memoryColumns, meParam, reindexAll, toView, type MemoryRow } from '../core/memory';
import { agentName } from '../core/team';
import { personOf, seenEvent } from '../core/visibility';
import { assertTarget } from '../core/targets';
import { ENTITY_KINDS, listAliases, type EntityKind } from '../core/resolve';
import { bumpRev, iso } from '../core/util';
import type { Env, HubContext } from '../env';
import { HybridSearch } from '../search/hybrid';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };

/**
 * Dashboard API. Polling is two-tier: /pulse reads a single change counter
 * (plus agent last-seen), and the client only fetches /snapshot when the
 * counter moved, which keeps D1 reads tiny while the dashboard sits open.
 */
export const admin = new Hono<AdminEnv>();

/** Secret-based keys are imported once per isolate, so agents show up before their first call. */
let imported = false;

/** The caller's own agents. */
async function agentsWithSeen(ctx: HubContext) {
  const { env, caller } = ctx;
  if (!caller.owner) {
    const { results } = await env.DB.prepare(
      `SELECT a.name, a.color, a.status, s.last_seen_at, s.last_tool FROM member_agents a LEFT JOIN agent_seen s ON s.agent = a.id WHERE a.user_id = ?1 ORDER BY a.name`,
    )
      .bind(caller.user)
      .all<{ name: string; color: string; status: string; last_seen_at: number | null; last_tool: string | null }>();
    return results.map((r) => ({ agent: r.name, configured: r.status === 'active', color: r.color, status: r.status, last_seen_at: iso(r.last_seen_at), last_tool: r.last_tool }));
  }
  if (!imported) {
    imported = true;
    await importEnvKeys(env).catch(() => (imported = false));
  }
  const [{ results: seenRows }, { results: rows }] = await Promise.all([
    env.DB.prepare(`SELECT agent, last_seen_at, last_tool FROM agent_seen WHERE instr(agent, '/') = 0`).all<{ agent: string; last_seen_at: number; last_tool: string | null }>(),
    env.DB.prepare(`SELECT name, color, status FROM agents`).all<{ name: string; color: string; status: string }>(),
  ]);
  const seen = new Map(seenRows.map((r) => [r.agent, r]));
  const reg = new Map(rows.map((r) => [r.name, r]));
  const names = [...new Set([...reg.keys(), ...seen.keys()])].sort();
  return names.map((agent) => ({
    agent,
    configured: reg.get(agent)?.status === 'active',
    color: reg.get(agent)?.color ?? null,
    status: reg.get(agent)?.status ?? null,
    last_seen_at: iso(seen.get(agent)?.last_seen_at),
    last_tool: seen.get(agent)?.last_tool ?? null,
  }));
}

admin.route('/agents', agentsAdmin);
admin.route('/team', teamAdmin);
admin.route('/audit', auditAdmin);
admin.route('/connectors', connectorsAdmin);
admin.route('/', summaryAdmin);
admin.use('/email', requireOwner);
admin.use('/email/*', requireOwner);
admin.route('/email', emailAdmin);

/** Also says who is signed in, so the dashboard only offers what that person can do. */
admin.get('/pulse', async (c) => {
  const env = c.env;
  const ctx = c.get('ctx');
  const [rev, agents, people] = await Promise.all([
    env.DB.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first<number>('v'),
    agentsWithSeen(ctx),
    ctx.team ? env.DB.prepare(`SELECT id, name FROM users`).all<{ id: string; name: string }>().then((r) => r.results) : [],
  ]);
  return c.json({ ok: true, rev: rev ?? 0, now: iso(Date.now()), agents, me: ctx.caller.user, owner: ctx.caller.owner, team: ctx.team, events: ctx.events, people });
});

admin.get('/snapshot', async (c) => {
  const ctx = c.get('ctx');
  const { env, now } = ctx;
  const me = meParam(ctx);
  const andSeen = (n: number) => (ctx.team ? `AND ${seenEvent('a', `?${n}`)}` : '');
  const dayStartParam = Number(c.req.query('day_start'));
  const dayStart = Number.isFinite(dayStartParam) && dayStartParam > 0 ? dayStartParam : now - (now % 86_400_000);

  const [rev, agents, actions, memories, claims, stats, events] = await Promise.all([
    env.DB.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first<number>('v'),
    agentsWithSeen(ctx),
    env.DB.prepare(`SELECT ${actionColumns(ctx)} FROM actions a WHERE 1 ${andSeen(1)} ORDER BY id DESC LIMIT 250`).bind(...me).all<ActionRow>(),
    env.DB.prepare(
      `SELECT ${memoryColumns(ctx)} FROM memories m WHERE 1 ${andVisible(ctx, 1)} ORDER BY created_at DESC LIMIT 600`,
    ).bind(...me).all<MemoryRow>(),
    openClaims(ctx),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM memories m WHERE active = 1 ${andVisible(ctx, 2)}) AS memories,
              (SELECT COUNT(*) FROM actions a WHERE created_at >= ?1 ${andSeen(2)}) AS actions_today,
              (SELECT COUNT(*) FROM actions a WHERE ${DUPLICATE} ${andSeen(2)}) AS duplicates_blocked,
              (SELECT COUNT(*) FROM actions a WHERE ${DUPLICATE} AND created_at >= ?1 ${andSeen(2)}) AS duplicates_blocked_today`,
    )
      .bind(dayStart, ...me)
      .first<Record<string, number>>(),
    // The activity feed: everything the viewer may read in full, whatever kind it is.
    listEntries(ctx, { limit: 250, feed: true }),
  ]);

  return c.json({
    ok: true,
    rev: rev ?? 0,
    now: iso(now),
    agents,
    stats: { ...stats, open_claims: claims.length },
    events: events.entries,
    actions: actions.results.map((a) => ({ ...toActionView(ctx, a), source_key: a.source_key })),
    memories: memories.results.map((m) => ({ ...toView(ctx, m), source_key: m.source_key, forgotten_by: m.forgotten_by })),
    claims: claims.map((cl) => ({
      target: cl.target,
      agent: agentName(ctx, cl.holder_agent),
      state: cl.state,
      ...(cl.step ? { step: cl.step } : {}),
      topic: cl.topic,
      source_key: cl.holder_key,
      claimed_at: iso(cl.claimed_at),
      expires_at: iso(cl.expires_at),
    })),
  });
});

admin.get('/target/:target', async (c) => {
  const target = assertTarget(decodeURIComponent(c.req.param('target')));
  const ctx = c.get('ctx');
  const [state, history] = await Promise.all([check(ctx, target), targetHistory(ctx, target, 200)]);
  return c.json({ ok: true, ...state, history: history.map((a) => ({ ...toActionView(ctx, a), source_key: a.source_key })) });
});

admin.post('/target/:target/release', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { step?: string };
  const event = await forceRelease(c.get('ctx'), assertTarget(decodeURIComponent(c.req.param('target'))), body?.step);
  return c.json({ ok: true, event });
});

admin.post('/target/:target/reopen', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { note?: string; step?: string };
  const event = await reopen(c.get('ctx'), assertTarget(decodeURIComponent(c.req.param('target'))), body.note, body.step);
  return c.json({ ok: true, event });
});

admin.delete('/action/:id', requireOwner, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw new HubError('validation_error', 'Action id must be a positive integer.', { field: 'id' });
  await deleteAction(c.get('ctx'), id);
  await recordEvent(c.get('ctx'), { kind: 'data', outcome: 'deleted', payload: { events: 1 } });
  return c.json({ ok: true, deleted: id });
});

admin.get('/memory/:id', async (c) => {
  const chain = await memoryChain(c.get('ctx'), c.req.param('id'));
  return c.json({ ok: true, id: c.req.param('id'), chain });
});

admin.post('/memory/:id/forget', async (c) => {
  return c.json({ ok: true, ...(await forget(c.get('ctx'), c.req.param('id'))) });
});

/** Meaning-aware memory search for the dashboard's search box. */
admin.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 3) return c.json({ ok: true, hits: [], mode: 'keyword' });
  const outcome = await new HybridSearch(c.env).search({ q: q.slice(0, 200), limit: 30, includeInactive: false, viewer: meParam(c.get('ctx'))[0] });
  return c.json({ ok: true, mode: outcome.mode, hits: outcome.hits.map((h) => ({ id: h.id, match: h.match })) });
});

admin.post('/reindex', requireOwner, async (c) => c.json({ ok: true, ...(await reindexAll(c.get('ctx'))) }));

// ── entity aliases ──────────────────────────────────────────────────────────

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

admin.get('/aliases', requireOwner, async (c) => c.json({ ok: true, aliases: await listAliases(c.env.DB) }));

/**
 * Add or change an alias for an organization, person, product or place:
 * { alias: "coke-canada", canonical: "coca-cola", kind: "organization" }. Existing targets are not rewritten.
 */
admin.put('/aliases', requireOwner, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { alias?: string; canonical?: string; kind?: string };
  const alias = body.alias?.trim().toLowerCase() ?? '';
  const canonical = body.canonical?.trim().toLowerCase() ?? '';
  const kind = (body.kind?.trim().toLowerCase() || 'organization') as EntityKind;
  if (!SLUG.test(alias) || !SLUG.test(canonical) || alias === canonical || !ENTITY_KINDS.includes(kind)) {
    throw new HubError('validation_error', `alias and canonical must be different lowercase-hyphen slugs; kind one of ${ENTITY_KINDS.join(', ')}.`, {
      example: { alias: 'nyc', canonical: 'new-york', kind: 'place' },
    });
  }
  await c.env.DB.prepare(
    `INSERT INTO entity_aliases (alias, canonical, kind) VALUES (?1, ?2, ?3) ON CONFLICT(alias) DO UPDATE SET canonical = excluded.canonical, kind = excluded.kind`,
  )
    .bind(alias, canonical, kind)
    .run();
  return c.json({ ok: true, alias, canonical, kind });
});

admin.delete('/aliases/:alias', requireOwner, async (c) => {
  const res = await c.env.DB.prepare(`DELETE FROM entity_aliases WHERE alias = ?1`).bind(c.req.param('alias')).run();
  if (res.meta.changes === 0) throw new HubError('not_found', `No alias ${c.req.param('alias')}.`);
  return c.json({ ok: true });
});

// ── purge (test-data cleanup) ───────────────────────────────────────────────

/**
 * Hard-delete every item under one entity slug and/or every memory in one topic,
 * e.g. { entity: "verify-abc123", topic: "verify-abc123" }. Scoped on purpose: no
 * wildcard, no "delete all". Returns the memory ids removed so callers can
 * clean the vector index. Only the owner's own data: teammates' rows stay.
 */
admin.post('/purge', requireOwner, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { entity?: string; org?: string; topic?: string };
  const org = (body.entity ?? body.org)?.trim().toLowerCase();
  const topic = body.topic?.trim().toLowerCase();
  if ((!org || !SLUG.test(org)) && (!topic || !SLUG.test(topic))) {
    throw new HubError('validation_error', 'Give an entity and/or topic slug to purge.', { example: { entity: 'verify-abc123', topic: 'verify-abc123' } });
  }
  const db = c.env.DB;
  const pattern = org ? `%:${org}:%` : null;
  const { team, crm } = c.get('ctx');
  const mine = team ? `AND user_id = 'owner'` : '';
  const held = (table: string) => (team ? `AND ${personOf(table)} = 'owner'` : '');
  const ids = topic ? (await db.prepare(`SELECT id FROM memories WHERE topic = ?1 ${mine}`).bind(topic).all<{ id: string }>()).results.map((r) => r.id) : [];
  const results = await db.batch([
    db.prepare(`DELETE FROM actions WHERE ?1 IS NOT NULL AND target LIKE ?1 ${mine} RETURNING 1`).bind(pattern),
    db.prepare(`DELETE FROM claims WHERE ?1 IS NOT NULL AND target LIKE ?1 ${held('claims')} RETURNING 1`).bind(pattern),
    db.prepare(`UPDATE memories SET replaces_id = NULL, replaced_by = NULL WHERE ?1 IS NOT NULL AND topic = ?1 ${mine}`).bind(topic ?? null),
    db.prepare(`DELETE FROM memories WHERE ?1 IS NOT NULL AND topic = ?1 ${mine} RETURNING 1`).bind(topic ?? null),
    db.prepare(`DELETE FROM ledger WHERE ?1 IS NOT NULL AND target LIKE ?1 ${held('ledger')}`).bind(pattern),
    ...(team ? [db.prepare(`DELETE FROM person_items WHERE ?1 IS NOT NULL AND target LIKE ?1 ${mine}`).bind(pattern)] : []),
    // Contacts first, while the purged writes still say which they were. One other writes still use is kept.
    ...(crm
      ? [
          db.prepare(
            `DELETE FROM connector_contacts WHERE ?1 IS NOT NULL
               AND EXISTS (SELECT 1 FROM connector_writes w WHERE w.connector = connector_contacts.connector AND w.contact = connector_contacts.contact AND w.target LIKE ?1 AND w.person = 'owner')
               AND NOT EXISTS (SELECT 1 FROM connector_writes w WHERE w.connector = connector_contacts.connector AND w.contact = connector_contacts.contact AND NOT (w.target LIKE ?1 AND w.person = 'owner'))`,
          ).bind(pattern),
          db.prepare(`DELETE FROM connector_writes WHERE ?1 IS NOT NULL AND target LIKE ?1 AND person = 'owner'`).bind(pattern),
        ]
      : []),
    bumpRev(db),
  ]);
  if (ids.length && c.env.VECTORS) c.executionCtx.waitUntil(c.env.VECTORS.deleteByIds(ids).catch(() => undefined));
  await recordEvent(c.get('ctx'), {
    kind: 'data',
    outcome: 'purged',
    subject: org ?? topic ?? null,
    payload: { entity: org ?? null, topic: topic ?? null, memories: ids.length },
  });
  // Counted from RETURNING: D1's `changes` includes what the event and search triggers delete.
  return c.json({ ok: true, actions: results[0]!.results.length, claims: results[1]!.results.length, memories: results[3]!.results.length });
});
