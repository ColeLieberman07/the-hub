import { HubError } from '../core/errors';
import { recordEvent } from '../core/events';
import { readSchema, type Schema } from '../core/schema';
import { OWNER } from '../core/team';
import { bumpRev, shortId } from '../core/util';
import type { Caller, Env } from '../env';
import { isDashboardKey, randomSecret, sha256Hex } from './keys';

/**
 * Dashboard logins and invites. DASHBOARD_KEY is the owner. A teammate gets a
 * personal key, shown once when they accept an invite; only its hash is kept.
 * An invite link works once, until it expires or is revoked. Its token travels
 * in the URL fragment (never sent to a server by the browser) and then in a
 * POST body, so it doesn't end up in logs, and opening the link doesn't use it.
 */

const HOUR = 3_600_000;
export const DEFAULT_INVITE_HOURS = 72;
export const MAX_INVITE_HOURS = 168;
export const HANDLE = /^[a-z][a-z0-9-]{1,14}$/;
const RESERVED = new Set([OWNER, 'dashboard', 'admin', 'hub', 'system', 'me', 'team']);

const loginCaller = (user: string): Caller => (user === OWNER ? { agent: 'dashboard', keyId: 'dashboard:admin', user, owner: true } : { agent: `${user}/dashboard`, keyId: `${user}/dashboard:login`, user, owner: false });

/** Who is signing in to the dashboard, or null. Looked up on every request, so a removed person is out at once. */
export async function resolveLogin(env: Env, presented: string | null): Promise<(Schema & { caller: Caller }) | null> {
  const schema = await readSchema(env.DB);
  const { team } = schema;
  if (await isDashboardKey(env, presented)) return { caller: loginCaller(OWNER), ...schema };
  if (!team || !presented || presented.length > 256) return null;
  const row = await env.DB.prepare(`SELECT id FROM users WHERE login_hash = ?1 AND status = 'active' AND role = 'member'`).bind(await sha256Hex(presented)).first<{ id: string }>();
  return row ? { caller: loginCaller(row.id), ...schema } : null;
}

export async function createInvite(env: Env, now: number, hours: number, forUser: string | null): Promise<{ id: string; token: string; expires_at: number }> {
  const token = `inv_${randomSecret()}`;
  const id = shortId('i');
  const expires = now + Math.round(hours * HOUR);
  const res = await env.DB.prepare(
    `INSERT INTO invites (id, for_user, token_hash, created_at, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?2 IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = ?2 AND status = 'active' AND role = 'member')`,
  )
    .bind(id, forUser, await sha256Hex(token), now, expires)
    .run();
  if (!res.meta.changes) throw new HubError('not_found', `No active teammate "${forUser}".`, { field: 'for_user' });
  return { id, token, expires_at: expires };
}

const OPEN = `used_at IS NULL AND revoked_at IS NULL`;
const invalid = () => new HubError('invalid_invite', 'This invite link no longer works: it was used, revoked or has expired.', { hint: 'Ask the hub owner for a new one.' });

/** What an invite is for, without using it. */
export async function readInvite(env: Env, token: string, now: number): Promise<{ for_user: string | null; expires_at: number }> {
  const row = await env.DB.prepare(`SELECT for_user, expires_at FROM invites WHERE token_hash = ?1 AND ${OPEN} AND expires_at > ?2`)
    .bind(await sha256Hex(token), now)
    .first<{ for_user: string | null; expires_at: number }>();
  if (!row) throw invalid();
  return row;
}

/**
 * Use an invite: create the person (or, for a login reset, replace their key).
 * The conditional UPDATE decides who gets it. accepted_hash is unique to each
 * request, so the statement after it only acts for the request that won.
 */
export async function acceptInvite(env: Env, token: string, now: number, input: { handle?: string; name?: string }): Promise<{ user: string; key: string }> {
  const invite = await readInvite(env, token, now);
  const user = invite.for_user ?? input.handle?.trim().toLowerCase() ?? '';
  if (!invite.for_user && (!HANDLE.test(user) || RESERVED.has(user))) {
    throw new HubError('validation_error', 'Handle: 2-15 characters, lowercase letters, digits and hyphens, starting with a letter. It can’t be changed later.', { field: 'handle', example: { handle: 'sam', name: 'Sam' } });
  }
  const name = cleanName(input.name) || user;
  const key = `hub_login_${randomSecret()}`;
  const hash = await sha256Hex(key);
  const db = env.DB;
  const [won] = await db.batch([
    db
      .prepare(
        `UPDATE invites SET used_at = ?2, used_by = ?3, accepted_hash = ?4
          WHERE token_hash = ?1 AND ${OPEN} AND expires_at > ?2
            AND CASE WHEN for_user IS NULL THEN NOT EXISTS (SELECT 1 FROM users WHERE id = ?3)
                     ELSE for_user = ?3 AND EXISTS (SELECT 1 FROM users WHERE id = ?3 AND status = 'active') END`,
      )
      .bind(await sha256Hex(token), now, user, hash),
    invite.for_user
      ? db.prepare(`UPDATE users SET login_hash = ?2, login_hint = ?3 WHERE id = ?1 AND EXISTS (SELECT 1 FROM invites WHERE accepted_hash = ?2)`).bind(user, hash, key.slice(-4))
      : db
          .prepare(
            `INSERT INTO users (id, name, role, login_hash, login_hint, invite_id, created_at)
             SELECT ?1, ?2, 'member', ?3, ?4, i.id, ?5 FROM invites i WHERE i.accepted_hash = ?3`,
          )
          .bind(user, name, hash, key.slice(-4), now),
    bumpRev(db),
  ]);
  if (!won!.meta.changes) {
    await readInvite(env, token, now); // throws when someone else used it first
    throw new HubError('conflict', `The handle "${user}" is taken.`, { field: 'handle', hint: 'Pick another one; the invite still works.' });
  }
  const { events } = await readSchema(db);
  await recordEvent({ env, now, events, caller: { user, agent: `${user}/dashboard` } }, { kind: 'team', outcome: invite.for_user ? 'new_login_key' : 'joined', subject: user });
  return { user, key };
}

/** A display name on one line, or ''. */
export const cleanName = (raw: unknown): string =>
  typeof raw === 'string'
    ? raw
        .replace(/[\p{C}\s]+/gu, ' ')
        .trim()
        .slice(0, 40)
    : '';
