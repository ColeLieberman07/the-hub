import { Hono } from 'hono';
import { agentsAdmin } from './agents';
import { emailAdmin } from '../email/routes';
import { importEnvKeys } from '../auth/keys';
import { ACTION_COLUMNS, check, deleteAction, forceRelease, openClaims, reopen, targetHistory, toActionView, type ActionRow } from '../core/actions';
import { HubError } from '../core/errors';
import { DUPLICATE } from '../core/ledger';
import { forget, memoryChain, reindexAll, toView, type MemoryRow } from '../core/memory';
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

async function agentsWithSeen(env: Env) {
  if (!imported) {
    imported = true;
    await importEnvKeys(env).catch(() => (imported = false));
  }
  const [{ results: seenRows }, { results: rows }] = await Promise.all([
    env.DB.prepare(`SELECT agent, last_seen_at, last_tool FROM agent_seen`).all<{ agent: string; last_seen_at: number; last_tool: string | null }>(),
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
admin.route('/email', emailAdmin);

admin.get('/pulse', async (c) => {
  const env = c.env;
  const [rev, agents] = await Promise.all([env.DB.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first<number>('v'), agentsWithSeen(env)]);
  return c.json({ ok: true, rev: rev ?? 0, now: iso(Date.now()), agents });
});

admin.get('/snapshot', async (c) => {
  const env = c.env;
  const now = Date.now();
  const dayStartParam = Number(c.req.query('day_start'));
  const dayStart = Number.isFinite(dayStartParam) && dayStartParam > 0 ? dayStartParam : now - (now % 86_400_000);

  const [rev, agents, actions, memories, claims, stats] = await Promise.all([
    env.DB.prepare(`SELECT v FROM meta WHERE k = 'rev'`).first<number>('v'),
    agentsWithSeen(env),
    env.DB.prepare(`SELECT ${ACTION_COLUMNS} FROM actions ORDER BY id DESC LIMIT 250`).all<ActionRow>(),
    env.DB.prepare(
      `SELECT id, fact, topic, kind, source_agent, source_key, created_at, replaces_id, replaced_by, active, forgotten_at, forgotten_by
         FROM memories ORDER BY created_at DESC LIMIT 600`,
    ).all<MemoryRow>(),
    openClaims(env.DB, now),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM memories WHERE active = 1) AS memories,
              (SELECT COUNT(*) FROM actions WHERE created_at >= ?1) AS actions_today,
              (SELECT COUNT(*) FROM actions WHERE ${DUPLICATE}) AS duplicates_blocked,
              (SELECT COUNT(*) FROM actions WHERE ${DUPLICATE} AND created_at >= ?1) AS duplicates_blocked_today`,
    )
      .bind(dayStart)
      .first<Record<string, number>>(),
  ]);

  return c.json({
    ok: true,
    rev: rev ?? 0,
    now: iso(now),
    agents,
    stats: { ...stats, open_claims: claims.length },
    actions: actions.results.map((a) => ({ ...toActionView(a), source_key: a.source_key })),
    memories: memories.results.map((m) => ({ ...toView(m), source_key: m.source_key, forgotten_by: m.forgotten_by })),
    claims: claims.map((cl) => ({
      target: cl.target,
      agent: cl.holder_agent,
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
  const [state, history] = await Promise.all([check(ctx, target), targetHistory(c.env.DB, target, 200)]);
  return c.json({ ok: true, ...state, history: history.map((a) => ({ ...toActionView(a), source_key: a.source_key })) });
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

admin.delete('/action/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw new HubError('validation_error', 'Action id must be a positive integer.', { field: 'id' });
  await deleteAction(c.get('ctx'), id);
  return c.json({ ok: true, deleted: id });
});

admin.get('/memory/:id', async (c) => {
  const chain = await memoryChain(c.env.DB, c.req.param('id'));
  return c.json({ ok: true, id: c.req.param('id'), chain });
});

admin.post('/memory/:id/forget', async (c) => {
  return c.json({ ok: true, ...(await forget(c.get('ctx'), c.req.param('id'))) });
});

/** Meaning-aware memory search for the dashboard's search box. */
admin.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 3) return c.json({ ok: true, hits: [], mode: 'keyword' });
  const outcome = await new HybridSearch(c.env).search({ q: q.slice(0, 200), limit: 30, includeInactive: false });
  return c.json({ ok: true, mode: outcome.mode, hits: outcome.hits.map((h) => ({ id: h.id, match: h.match })) });
});

admin.post('/reindex', async (c) => c.json({ ok: true, ...(await reindexAll(c.get('ctx'))) }));

// ── entity aliases ──────────────────────────────────────────────────────────

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

admin.get('/aliases', async (c) => c.json({ ok: true, aliases: await listAliases(c.env.DB) }));

/**
 * Add or change an alias for an organization, person, product or place:
 * { alias: "coke-canada", canonical: "coca-cola", kind: "organization" }. Existing targets are not rewritten.
 */
admin.put('/aliases', async (c) => {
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

admin.delete('/aliases/:alias', async (c) => {
  const res = await c.env.DB.prepare(`DELETE FROM entity_aliases WHERE alias = ?1`).bind(c.req.param('alias')).run();
  if (res.meta.changes === 0) throw new HubError('not_found', `No alias ${c.req.param('alias')}.`);
  return c.json({ ok: true });
});

// ── purge (test-data cleanup) ───────────────────────────────────────────────

/**
 * Hard-delete every item under one entity slug and/or every memory in one topic,
 * e.g. { entity: "verify-abc123", topic: "verify-abc123" }. Scoped on purpose: no
 * wildcard, no "delete all". Returns the memory ids removed so callers can
 * clean the vector index.
 */
admin.post('/purge', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { entity?: string; org?: string; topic?: string };
  const org = (body.entity ?? body.org)?.trim().toLowerCase();
  const topic = body.topic?.trim().toLowerCase();
  if ((!org || !SLUG.test(org)) && (!topic || !SLUG.test(topic))) {
    throw new HubError('validation_error', 'Give an entity and/or topic slug to purge.', { example: { entity: 'verify-abc123', topic: 'verify-abc123' } });
  }
  const db = c.env.DB;
  const pattern = org ? `%:${org}:%` : null;
  const ids = topic ? (await db.prepare(`SELECT id FROM memories WHERE topic = ?1`).bind(topic).all<{ id: string }>()).results.map((r) => r.id) : [];
  const results = await db.batch([
    db.prepare(`DELETE FROM actions WHERE ?1 IS NOT NULL AND target LIKE ?1`).bind(pattern),
    db.prepare(`DELETE FROM claims WHERE ?1 IS NOT NULL AND target LIKE ?1`).bind(pattern),
    db.prepare(`UPDATE memories SET replaces_id = NULL, replaced_by = NULL WHERE ?1 IS NOT NULL AND topic = ?1`).bind(topic ?? null),
    db.prepare(`DELETE FROM memories WHERE ?1 IS NOT NULL AND topic = ?1`).bind(topic ?? null),
    db.prepare(`DELETE FROM ledger WHERE ?1 IS NOT NULL AND target LIKE ?1`).bind(pattern),
    bumpRev(db),
  ]);
  if (ids.length && c.env.VECTORS) c.executionCtx.waitUntil(c.env.VECTORS.deleteByIds(ids).catch(() => undefined));
  return c.json({ ok: true, actions: results[0]!.meta.changes, claims: results[1]!.meta.changes, memories: results[3]!.meta.changes });
});
