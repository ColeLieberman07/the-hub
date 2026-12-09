import type { Caller, Env } from '../env';

/**
 * Agent keys live in the `agents` table as SHA-256 hashes; the key itself is
 * shown once when created or rotated and never stored. A lookup is one
 * indexed equality query on the hash, with no cache, so a revoked or rotated
 * key stops working on the very next request.
 *
 * Migration path: keys that still exist as Worker secrets (HUB_KEY_<AGENT>)
 * are imported the first time they are used, or when the agent list is
 * opened, but only for agents that have no row yet. Once an agent has a row,
 * its secret is ignored, so rotating or revoking it in the dashboard wins.
 */

const PREFIX = 'HUB_KEY_';
const MIN_KEY_LENGTH = 24;
export const AGENT_NAME = /^[a-z][a-z0-9-]{1,23}$/;
export const RESERVED_AGENTS = new Set(['dashboard', 'admin', 'hub', 'system']);
export const PALETTE = ['#D97757', '#10A37F', '#EA4B71', '#3B82F6', '#A855F7', '#F5A524', '#06B6D4', '#84CC16', '#14B8A6', '#EAB308'];
const KNOWN_COLORS: Record<string, string> = { claude: '#D97757', chatgpt: '#10A37F', n8n: '#EA4B71', zapier: '#F5A524' };

export interface AgentRow {
  name: string;
  color: string;
  status: 'active' | 'revoked';
  key_hash: string | null;
  key_fp: string | null;
  key_hint: string | null;
  created_at: number;
  key_created_at: number;
  revoked_at: number | null;
  source: 'dashboard' | 'imported';
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function envKeys(env: Env): Array<{ agent: string; value: string }> {
  return Object.entries(env as unknown as Record<string, unknown>)
    .filter((e): e is [string, string] => e[0].startsWith(PREFIX) && typeof e[1] === 'string' && e[1].length >= MIN_KEY_LENGTH)
    .map(([name, value]) => ({ agent: name.slice(PREFIX.length).toLowerCase(), value }))
    .filter((k) => AGENT_NAME.test(k.agent));
}

/** A fresh key: hub_<agent>_<256 random bits, base64url>. */
export function generateKey(agent: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `hub_${agent}_${b64}`;
}

export async function pickColor(db: D1Database, agent: string): Promise<string> {
  if (KNOWN_COLORS[agent]) return KNOWN_COLORS[agent]!;
  const { results } = await db.prepare(`SELECT color FROM agents`).all<{ color: string }>();
  const used = new Set(results.map((r) => r.color));
  return PALETTE.find((c) => !used.has(c)) ?? PALETTE[results.length % PALETTE.length]!;
}

/** Statement that stores a key for an agent (insert or replace the key of an existing row). */
export function keyColumns(key: string, hash: string): { key_hash: string; key_fp: string; key_hint: string } {
  return { key_hash: hash, key_fp: hash.slice(0, 8), key_hint: key.slice(-4) };
}

/** Import Worker-secret keys for agents that have no row yet. Never touches existing rows. */
export async function importEnvKeys(env: Env, now = Date.now()): Promise<number> {
  const keys = envKeys(env);
  if (!keys.length) return 0;
  let imported = 0;
  for (const k of keys) {
    const hash = await sha256Hex(k.value);
    const color = await pickColor(env.DB, k.agent);
    const c = keyColumns(k.value, hash);
    const r = await env.DB.prepare(
      `INSERT INTO agents (name, color, status, key_hash, key_fp, key_hint, created_at, key_created_at, source)
       VALUES (?1, ?2, 'active', ?3, ?4, ?5, ?6, ?6, 'imported')
       ON CONFLICT DO NOTHING`,
    )
      .bind(k.agent, color, c.key_hash, c.key_fp, c.key_hint, now)
      .run();
    imported += r.meta.changes;
  }
  return imported;
}

/** Resolve a presented key to an agent identity, or null. */
export async function resolveAgentKey(env: Env, presented: string | null | undefined): Promise<Caller | null> {
  if (!presented || presented.length < MIN_KEY_LENGTH || presented.length > 256) return null;
  const hash = await sha256Hex(presented);
  const row = await env.DB.prepare(`SELECT name, status FROM agents WHERE key_hash = ?1`).bind(hash).first<{ name: string; status: string }>();
  if (row) return row.status === 'active' ? { agent: row.name, keyId: `${row.name}:${hash.slice(0, 8)}` } : null;

  // Not in the table: a Worker-secret key not imported yet? Compare against every secret (no early exit).
  let match: string | null = null;
  for (const k of envKeys(env)) if (constantTimeEqual(await sha256Hex(k.value), hash)) match = k.agent;
  if (!match) return null;
  const exists = await env.DB.prepare(`SELECT 1 FROM agents WHERE name = ?1`).bind(match).first();
  if (exists) return null; // the agent was rotated or revoked in the dashboard: the old secret is dead
  await importEnvKeys(env);
  return { agent: match, keyId: `${match}:${hash.slice(0, 8)}` };
}

export async function isDashboardKey(env: Env, presented: string | null | undefined): Promise<boolean> {
  if (!env.DASHBOARD_KEY || !presented || presented.length > 256) return false;
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(env.DASHBOARD_KEY)]);
  return constantTimeEqual(a, b);
}

export const DASHBOARD_CALLER: Caller = { agent: 'dashboard', keyId: 'dashboard:admin' };
