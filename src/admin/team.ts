import { Hono, type Context } from 'hono';
import { cleanName, createInvite, DEFAULT_INVITE_HOURS, MAX_INVITE_HOURS } from '../auth/login';
import { HubError } from '../core/errors';
import { recordEvent } from '../core/events';
import { bumpRev, iso, normalizeTopic } from '../core/util';
import type { Env, HubContext } from '../env';
import { requireOwner } from './access';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };
type C = Context<AdminEnv>;

/** People, invites and what each person shares. */
export const teamAdmin = new Hono<AdminEnv>();

teamAdmin.use('*', async (c, next) => {
  if (!c.get('ctx').team) throw new HubError('not_configured', 'Team mode needs database migration 0009.', { hint: 'Run: npm run db:migrate' });
  await next();
});

const body = async (c: C): Promise<Record<string, unknown>> => {
  const b: unknown = await c.req.json().catch(() => null);
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
};

teamAdmin.get('/', async (c) => {
  const { env, caller, now } = c.get('ctx');
  const db = env.DB;
  const [people, shares, topics, invites] = await db.batch([
    db.prepare(`SELECT id, name, role, status, created_at FROM users ORDER BY role DESC, created_at`),
    db.prepare(`SELECT user_id AS user, topic, shared_at FROM topic_shares ORDER BY topic, user_id`),
    db
      .prepare(
        `SELECT t.topic, SUM(t.items) AS items, SUM(t.facts) AS facts, EXISTS (SELECT 1 FROM topic_shares s WHERE s.user_id = ?1 AND s.topic = t.topic) AS shared
           FROM (SELECT topic, COUNT(*) AS items, 0 AS facts FROM person_items WHERE user_id = ?1 AND topic IS NOT NULL GROUP BY topic
                 UNION ALL SELECT topic, 0, COUNT(*) FROM memories WHERE user_id = ?1 AND active = 1 GROUP BY topic
                 UNION ALL SELECT topic, 0, 0 FROM topic_shares WHERE user_id = ?1) t
          GROUP BY t.topic ORDER BY items + facts DESC, t.topic`,
      )
      .bind(caller.user),
    db.prepare(`SELECT id, for_user, created_at, expires_at, used_at, used_by, revoked_at FROM invites WHERE ?1 = 1 ORDER BY created_at DESC LIMIT 50`).bind(caller.owner ? 1 : 0),
  ]);
  type Invite = { id: string; for_user: string | null; created_at: number; expires_at: number; used_at: number | null; used_by: string | null; revoked_at: number | null };
  return c.json({
    ok: true,
    me: caller.user,
    owner: caller.owner,
    people: (people!.results as Array<{ created_at: number }>).map((p) => ({ ...p, created_at: iso(p.created_at) })),
    shares: (shares!.results as Array<{ shared_at: number }>).map((s) => ({ ...s, shared_at: iso(s.shared_at) })),
    topics: (topics!.results as Array<{ shared: number }>).map((t) => ({ ...t, shared: t.shared === 1 })),
    invites: (invites!.results as Invite[]).map((i) => ({
      id: i.id,
      for_user: i.for_user,
      state: i.used_at ? 'used' : i.revoked_at ? 'revoked' : i.expires_at <= now ? 'expired' : 'open',
      used_by: i.used_by,
      created_at: iso(i.created_at),
      expires_at: iso(i.expires_at),
    })),
  });
});

teamAdmin.put('/me', async (c) => {
  const { env, caller } = c.get('ctx');
  const name = cleanName((await body(c)).name);
  if (!name) throw new HubError('validation_error', 'Send {"name": "..."} (1-40 characters).', { field: 'name' });
  await env.DB.batch([env.DB.prepare(`UPDATE users SET name = ?2 WHERE id = ?1`).bind(caller.user, name), bumpRev(env.DB)]);
  return c.json({ ok: true, name });
});

/** Share or unshare the caller's own work in one topic. Takes effect on the next read. */
teamAdmin.put('/topics/:topic', async (c) => {
  const { env, caller, now } = c.get('ctx');
  const { shared } = await body(c);
  const topic = c.req.param('topic');
  if (typeof shared !== 'boolean' || !topic || normalizeTopic(topic) !== topic) {
    throw new HubError('validation_error', 'Send {"shared": true|false} for an existing topic slug.', { field: 'shared' });
  }
  await env.DB.batch([
    shared
      ? env.DB.prepare(`INSERT INTO topic_shares (user_id, topic, shared_at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING`).bind(caller.user, topic, now)
      : env.DB.prepare(`DELETE FROM topic_shares WHERE user_id = ?1 AND topic = ?2`).bind(caller.user, topic),
    bumpRev(env.DB),
  ]);
  await recordEvent(c.get('ctx'), { kind: 'share', outcome: shared ? 'shared' : 'unshared', subject: topic, topic });
  return c.json({ ok: true, topic, shared });
});

/** One-time link for a new person, or with for_user a new login key for an existing one. Shown once. */
teamAdmin.post('/invites', requireOwner, async (c) => {
  const { env, now } = c.get('ctx');
  const b = await body(c);
  const hours = b.expires_hours ?? DEFAULT_INVITE_HOURS;
  if (typeof hours !== 'number' || !(hours >= 1 && hours <= MAX_INVITE_HOURS)) {
    throw new HubError('validation_error', `expires_hours must be 1-${MAX_INVITE_HOURS}.`, { field: 'expires_hours' });
  }
  if (b.for_user !== undefined && typeof b.for_user !== 'string') throw new HubError('validation_error', 'for_user must be a handle.', { field: 'for_user' });
  const inv = await createInvite(env, now, hours, b.for_user ?? null);
  await recordEvent(c.get('ctx'), { kind: 'team', outcome: 'invited', subject: (b.for_user as string | undefined) ?? null, payload: { invite: inv.id } });
  return c.json({ ok: true, id: inv.id, link: `${new URL(c.req.url).origin}/#invite=${inv.token}`, expires_at: iso(inv.expires_at) });
});

teamAdmin.delete('/invites/:id', requireOwner, async (c) => {
  const { env, now } = c.get('ctx');
  const res = await env.DB.prepare(`UPDATE invites SET revoked_at = ?2 WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL`).bind(c.req.param('id'), now).run();
  if (!res.meta.changes) throw new HubError('not_found', 'No open invite with that id.');
  await recordEvent(c.get('ctx'), { kind: 'team', outcome: 'invite_revoked', payload: { invite: c.req.param('id') } });
  return c.json({ ok: true, revoked: true });
});

/**
 * Remove a person: login, agent keys and open login links stop working at once.
 * Their work stays, so nothing they did gets repeated. The handle is never reused.
 */
teamAdmin.post('/people/:id/remove', requireOwner, async (c) => {
  const { env, now } = c.get('ctx');
  const id = c.req.param('id');
  const db = env.DB;
  const [res] = await db.batch([
    db.prepare(`UPDATE users SET status = 'removed', removed_at = ?2, login_hash = NULL WHERE id = ?1 AND role = 'member' AND status = 'active'`).bind(id, now),
    db.prepare(`UPDATE member_agents SET status = 'revoked', key_hash = NULL, revoked_at = ?2 WHERE user_id = ?1 AND status = 'active' AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'removed')`).bind(id, now),
    db.prepare(`UPDATE invites SET revoked_at = ?2 WHERE for_user = ?1 AND used_at IS NULL AND revoked_at IS NULL`).bind(id, now),
    bumpRev(db),
  ]);
  if (!res!.meta.changes) throw new HubError('not_found', `No active teammate "${id}".`);
  await recordEvent(c.get('ctx'), { kind: 'team', outcome: 'removed', subject: id });
  return c.json({ ok: true, removed: id });
});
