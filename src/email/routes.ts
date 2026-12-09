/**
 * Email connections. Dashboard-only routes live under /api/admin/email; the
 * provider redirects back to the public /oauth/callback/<provider>, which is
 * protected by a one-time state value created by an authenticated dashboard
 * request (and a PKCE verifier that never leaves the database).
 */
import { Hono } from 'hono';
import { HubError, toHubError } from '../core/errors';
import { iso } from '../core/util';
import type { Env, HubContext } from '../env';
import { classifyBatch, shouldSkip } from './classify';
import { decryptJson, encryptJson } from './crypto';
import { getProvider, PROVIDERS, providerById, senderDomain, type Tokens } from './providers';
import { ensureEmailAgent, sha256Short, syncConnection, type ConnectionRow } from './sync';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };

const STATE_TTL_MS = 10 * 60_000;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
async function challengeFor(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

const redirectUri = (origin: string, provider: string) => `${origin}/oauth/callback/${provider}`;

function tokenKeyOk(env: Env): boolean {
  try {
    return !!env.TOKEN_KEY && atob(env.TOKEN_KEY).length === 32;
  } catch {
    return false;
  }
}

// ── dashboard API ───────────────────────────────────────────────────────────

export const emailAdmin = new Hono<AdminEnv>();

emailAdmin.get('/', async (c) => {
  const origin = new URL(c.req.url).origin;
  const [{ results: conns }, { results: facts }] = await Promise.all([
    c.env.DB.prepare('SELECT id, provider, account, auto_sync, connected_at, last_sync_at, last_sync_result FROM email_connections ORDER BY connected_at').all<Omit<ConnectionRow, 'tokens'>>(),
    c.env.DB.prepare('SELECT id, connection_id, category, fact, sender_domain, email_date, link, target, memory_id, created_at FROM email_facts ORDER BY created_at DESC, id DESC LIMIT 30').all<{
      id: number;
      connection_id: string;
      category: string;
      fact: string;
      sender_domain: string | null;
      email_date: number | null;
      link: string | null;
      target: string | null;
      memory_id: string | null;
      created_at: number;
    }>(),
  ]);
  return c.json({
    ok: true,
    token_key: tokenKeyOk(c.env),
    providers: PROVIDERS.map((id) => ({ id, label: providerById[id].label, configured: providerById[id].configured(c.env), scopes: providerById[id].scopes, redirect_uri: redirectUri(origin, id) })),
    connections: conns.map((r) => ({
      id: r.id,
      provider: r.provider,
      account: r.account,
      auto_sync: r.auto_sync === 1,
      connected_at: iso(r.connected_at),
      last_sync_at: iso(r.last_sync_at),
      last_sync: r.last_sync_result ? JSON.parse(r.last_sync_result) : null,
    })),
    facts: facts.map((f) => ({ ...f, email_date: iso(f.email_date), created_at: iso(f.created_at) })),
  });
});

/** Start OAuth: returns the provider's consent URL; the dashboard navigates there. */
emailAdmin.post('/:provider/connect', async (c) => {
  const provider = getProvider(c.req.param('provider'));
  if (!provider.configured(c.env)) {
    throw new HubError('not_configured', `${provider.label} is not set up yet.`, { hint: 'Add the OAuth client ID and secret as Worker secrets. See EMAIL_SETUP.md.' });
  }
  if (!tokenKeyOk(c.env)) throw new HubError('not_configured', 'Token encryption is not set up.', { hint: 'Set the TOKEN_KEY secret. See EMAIL_SETUP.md.' });
  const state = randomToken();
  const verifier = randomToken();
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?1').bind(now - STATE_TTL_MS),
    c.env.DB.prepare('INSERT INTO oauth_states (state, provider, verifier, created_at) VALUES (?1, ?2, ?3, ?4)').bind(state, provider.id, verifier, now),
  ]);
  const url = provider.authorizeUrl(c.env, redirectUri(new URL(c.req.url).origin, provider.id), state, await challengeFor(verifier));
  return c.json({ ok: true, url });
});

emailAdmin.post('/:id/sync', async (c) => {
  const ctx = c.get('ctx');
  const summary = await syncConnection(c.env, ctx.waitUntil, c.req.param('id'));
  return c.json({ ok: true, summary });
});

emailAdmin.put('/:id/auto', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { auto?: unknown };
  if (typeof body.auto !== 'boolean') throw new HubError('validation_error', 'Send {"auto": true|false}.');
  const r = await c.env.DB.prepare('UPDATE email_connections SET auto_sync = ?2 WHERE id = ?1').bind(c.req.param('id'), body.auto ? 1 : 0).run();
  if (!r.meta.changes) throw new HubError('not_found', 'No such email connection.');
  return c.json({ ok: true, auto_sync: body.auto });
});

/** Disconnect: revoke at the provider where possible, then delete the stored tokens and read-markers. Extracted facts stay. */
emailAdmin.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const conn = await c.env.DB.prepare('SELECT * FROM email_connections WHERE id = ?1').bind(id).first<ConnectionRow>();
  if (!conn) throw new HubError('not_found', 'No such email connection.');
  let revoked = false;
  try {
    revoked = await getProvider(conn.provider).revoke(c.env, await decryptJson<Tokens>(c.env, conn.tokens));
  } catch {
    revoked = false; // tokens unreadable or provider unreachable: still delete them locally
  }
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM email_connections WHERE id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM email_seen WHERE connection_id = ?1').bind(id),
  ]);
  return c.json({
    ok: true,
    deleted: true,
    revoked_at_provider: revoked,
    note: revoked ? null : conn.provider === 'outlook' ? 'Tokens deleted. To also remove the app from your Microsoft account, open https://account.live.com/consent/Manage (personal) or https://myapps.microsoft.com (work or school).' : 'Tokens deleted. Google did not confirm revocation; check https://myaccount.google.com/permissions.',
  });
});

/**
 * Dry run: classify sample emails without reading a mailbox or writing
 * anything. Lets you (and the verify suite) check the model's judgement.
 */
emailAdmin.post('/preview', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { messages?: Array<{ from?: string; subject?: string; preview?: string }> };
  const msgs = (body.messages ?? []).slice(0, 10).map((m) => ({ domain: senderDomain(String(m.from ?? '')), subject: String(m.subject ?? ''), preview: String(m.preview ?? '') }));
  if (!msgs.length) throw new HubError('validation_error', 'Send {"messages":[{"from","subject","preview"}]} (up to 10).');
  const keep = msgs.map((m) => !shouldSkip(m));
  const toModel = msgs.filter((_, i) => keep[i]);
  const found = toModel.length ? await classifyBatch(c.env, toModel) : [];
  let j = 0;
  return c.json({ ok: true, results: msgs.map((m, i) => ({ domain: m.domain, skipped: !keep[i], extraction: keep[i] ? (found[j++] ?? null) : null })) });
});

// ── public OAuth callback ───────────────────────────────────────────────────

export const oauthPublic = new Hono<{ Bindings: Env }>();

oauthPublic.get('/callback/:provider', async (c) => {
  const back = (params: Record<string, string>) => c.redirect(`/?${new URLSearchParams(params)}#connections`, 302);
  const providerId = c.req.param('provider');
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code');
  const denied = c.req.query('error');
  try {
    const provider = getProvider(providerId);
    // One-time state: delete it whatever happens next.
    const row = state ? await c.env.DB.prepare('DELETE FROM oauth_states WHERE state = ?1 RETURNING provider, verifier, created_at').bind(state).first<{ provider: string; verifier: string; created_at: number }>() : null;
    if (!row || row.provider !== provider.id || Date.now() - row.created_at > STATE_TTL_MS) {
      return back({ email_error: 'That sign-in link expired or was already used. Click Connect again.' });
    }
    if (denied || !code) return back({ email_error: denied === 'access_denied' ? 'Access was not granted.' : `Sign-in failed (${(denied ?? 'no code').slice(0, 60)}).` });

    const tokens = await provider.exchange(c.env, code, redirectUri(new URL(c.req.url).origin, provider.id), row.verifier);
    if (!tokens.refresh_token) return back({ email_error: 'The provider did not grant offline access, so syncing would stop after an hour. Try connecting again.' });
    const account = await provider.account(tokens.access_token);
    const id = `${provider.id}:${await sha256Short(account.toLowerCase())}`;
    const now = Date.now();
    await ensureEmailAgent(c.env);
    await c.env.DB.prepare(
      `INSERT INTO email_connections (id, provider, account, tokens, auto_sync, connected_at) VALUES (?1, ?2, ?3, ?4, 0, ?5)
       ON CONFLICT(id) DO UPDATE SET tokens = excluded.tokens, account = excluded.account`,
    )
      .bind(id, provider.id, account, await encryptJson(c.env, tokens), now)
      .run();
    return back({ email_connected: provider.label });
  } catch (e) {
    const err = toHubError(e);
    console.error(JSON.stringify({ level: 'error', msg: 'oauth callback failed', provider: providerId, code: err.code }));
    return back({ email_error: err.message.slice(0, 160) });
  }
});
