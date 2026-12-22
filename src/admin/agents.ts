import { Hono } from 'hono';
import { AGENT_NAME, generateKey, importEnvKeys, keyColumns, PALETTE, pickColor, RESERVED_AGENTS, sha256Hex, type AgentRow } from '../auth/keys';
import { HubError } from '../core/errors';
import { DUPLICATE } from '../core/ledger';
import { bumpRev, iso } from '../core/util';
import type { Env, HubContext } from '../env';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };

/**
 * Agent manager: list, create, rotate, recolor, revoke. A new or rotated key
 * is returned exactly once in the response; afterwards only its last 4
 * characters are known (the hash can't be reversed).
 */
export const agentsAdmin = new Hono<AdminEnv>();

export interface AgentView {
  name: string;
  color: string;
  status: 'active' | 'revoked';
  key_masked: string | null;
  key_fp: string | null;
  source: string;
  created_at: string;
  key_created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_tool: string | null;
  items_found: number;
  duplicates_blocked: number;
  memories_saved: number;
}

const mask = (r: AgentRow) => (r.key_hint && r.status === 'active' ? `hub_${r.name}_••••••••${r.key_hint}` : null);

export async function listAgents(env: Env): Promise<AgentView[]> {
  await importEnvKeys(env);
  const { results } = await env.DB.prepare(
    `SELECT a.*, s.last_seen_at, s.last_tool,
            (SELECT COUNT(*) FROM actions x WHERE x.agent = a.name AND x.status = 'found') AS items_found,
            (SELECT COUNT(*) FROM actions x WHERE x.agent = a.name AND ${DUPLICATE}) AS duplicates_blocked,
            (SELECT COUNT(*) FROM memories m WHERE m.source_agent = a.name) AS memories_saved
       FROM agents a LEFT JOIN agent_seen s ON s.agent = a.name
      ORDER BY a.status ASC, a.created_at ASC`,
  ).all<AgentRow & { last_seen_at: number | null; last_tool: string | null; items_found: number; duplicates_blocked: number; memories_saved: number }>();
  return results.map((r) => ({
    name: r.name,
    color: r.color,
    status: r.status,
    key_masked: mask(r),
    key_fp: r.key_fp,
    source: r.source,
    created_at: iso(r.created_at)!,
    key_created_at: iso(r.key_created_at)!,
    revoked_at: iso(r.revoked_at),
    last_seen_at: iso(r.last_seen_at),
    last_tool: r.last_tool,
    items_found: r.items_found,
    duplicates_blocked: r.duplicates_blocked,
    memories_saved: r.memories_saved,
  }));
}

function connection(origin: string, name: string, key: string) {
  return { agent: name, key, mcp_url: `${origin}/mcp/${key}`, rest_base: `${origin}/api/v1`, header: 'x-hub-key' };
}

async function getAgent(db: D1Database, name: string): Promise<AgentRow> {
  const row = await db.prepare(`SELECT * FROM agents WHERE name = ?1`).bind(name).first<AgentRow>();
  if (!row) throw new HubError('not_found', `No agent named "${name}".`);
  return row;
}

const COLOR = /^#[0-9a-fA-F]{6}$/;

agentsAdmin.get('/', async (c) => c.json({ ok: true, agents: await listAgents(c.env), palette: PALETTE }));

/** Create { name, color? } → the key, shown once. */
agentsAdmin.post('/', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; color?: string };
  const name = body.name?.trim().toLowerCase() ?? '';
  if (!AGENT_NAME.test(name) || RESERVED_AGENTS.has(name)) {
    throw new HubError('validation_error', 'Agent name: 2-24 characters, lowercase letters, digits and hyphens, starting with a letter. Not dashboard/admin/hub/system.', {
      field: 'name',
      example: { name: 'extension' },
    });
  }
  if (body.color && !COLOR.test(body.color)) throw new HubError('validation_error', 'color must look like #3B82F6.', { field: 'color' });
  await importEnvKeys(c.env); // so an existing secret-based agent can't be shadowed
  const now = Date.now();
  const key = generateKey(name);
  const k = keyColumns(key, await sha256Hex(key));
  const color = body.color ?? (await pickColor(c.env.DB, name));
  const res = await c.env.DB.prepare(
    `INSERT INTO agents (name, color, status, key_hash, key_fp, key_hint, created_at, key_created_at, source)
     VALUES (?1, ?2, 'active', ?3, ?4, ?5, ?6, ?6, 'dashboard') ON CONFLICT DO NOTHING`,
  )
    .bind(name, color, k.key_hash, k.key_fp, k.key_hint, now)
    .run();
  if (!res.meta.changes) throw new HubError('conflict', `An agent named "${name}" already exists.`, { hint: 'Rotate its key instead, or pick another name.' });
  await bumpRev(c.env.DB).run();
  return c.json({ ok: true, created: true, ...connection(new URL(c.req.url).origin, name, key) });
});

/** New key for an agent; the old one stops working immediately. Also re-activates a revoked agent. */
agentsAdmin.post('/:name/rotate', async (c) => {
  const name = c.req.param('name');
  await importEnvKeys(c.env);
  await getAgent(c.env.DB, name);
  const key = generateKey(name);
  const k = keyColumns(key, await sha256Hex(key));
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE agents SET key_hash = ?2, key_fp = ?3, key_hint = ?4, key_created_at = ?5, status = 'active', revoked_at = NULL WHERE name = ?1`,
    ).bind(name, k.key_hash, k.key_fp, k.key_hint, Date.now()),
    bumpRev(c.env.DB),
  ]);
  return c.json({ ok: true, rotated: true, ...connection(new URL(c.req.url).origin, name, key) });
});

/** Revoke: the key is dropped (hash erased) and the agent can't authenticate until rotated. */
agentsAdmin.post('/:name/revoke', async (c) => {
  const name = c.req.param('name');
  await importEnvKeys(c.env);
  const row = await getAgent(c.env.DB, name);
  if (row.status === 'revoked') return c.json({ ok: true, revoked: true, already: true });
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE agents SET status = 'revoked', key_hash = NULL, revoked_at = ?2 WHERE name = ?1`).bind(name, Date.now()),
    bumpRev(c.env.DB),
  ]);
  return c.json({ ok: true, revoked: true });
});

agentsAdmin.put('/:name/color', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { color?: string };
  if (!body.color || !COLOR.test(body.color)) throw new HubError('validation_error', 'color must look like #3B82F6.', { field: 'color' });
  await getAgent(c.env.DB, c.req.param('name'));
  await c.env.DB.batch([c.env.DB.prepare(`UPDATE agents SET color = ?2 WHERE name = ?1`).bind(c.req.param('name'), body.color), bumpRev(c.env.DB)]);
  return c.json({ ok: true });
});

/**
 * Delete a revoked agent row that was created in the dashboard (test or
 * mistaken agents). Its history stays. Imported agents are never deleted:
 * deleting the row would let the old Worker secret import itself again.
 */
agentsAdmin.delete('/:name', async (c) => {
  const row = await getAgent(c.env.DB, c.req.param('name'));
  if (row.status !== 'revoked' || row.source !== 'dashboard') {
    throw new HubError('conflict', 'Only revoked agents created in the dashboard can be deleted.', { hint: 'Revoke it first.' });
  }
  await c.env.DB.batch([c.env.DB.prepare(`DELETE FROM agents WHERE name = ?1`).bind(row.name), c.env.DB.prepare(`DELETE FROM agent_seen WHERE agent = ?1`).bind(row.name), bumpRev(c.env.DB)]);
  return c.json({ ok: true, deleted: row.name });
});
