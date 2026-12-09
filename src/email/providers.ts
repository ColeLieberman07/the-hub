/**
 * Gmail (Gmail API) and Outlook (Microsoft Graph), read-only. Each provider
 * knows how to build its consent URL, exchange and refresh tokens, name the
 * account, list new inbox messages as metadata, and (Gmail only) revoke.
 *
 * Only message metadata is ever requested: subject, sender, date and the
 * short preview the provider generates (Gmail "snippet", Graph
 * "bodyPreview", both a couple of hundred characters). Full bodies are never
 * fetched, let alone stored.
 */
import { HubError } from '../core/errors';
import type { Env } from '../env';

export type ProviderId = 'gmail' | 'outlook';
export const PROVIDERS: ProviderId[] = ['gmail', 'outlook'];

export interface Tokens {
  access_token: string;
  refresh_token: string | null;
  /** epoch ms */
  expires_at: number;
}

export interface MailMeta {
  id: string;
  subject: string;
  from: string;
  preview: string;
  received_at: number;
  link: string;
}

export interface Provider {
  id: ProviderId;
  label: string;
  scopes: string[];
  configured(env: Env): boolean;
  authorizeUrl(env: Env, redirectUri: string, state: string, challenge: string): string;
  exchange(env: Env, code: string, redirectUri: string, verifier: string): Promise<Tokens>;
  refresh(env: Env, refreshToken: string): Promise<Tokens>;
  account(accessToken: string): Promise<string>;
  /** Inbox messages received at or after `since`, oldest first, at most `max`. */
  listSince(accessToken: string, account: string, since: number, max: number): Promise<{ messages: MailMeta[]; more: boolean }>;
  /** Best-effort revocation at the provider; false when the provider has no API for it. */
  revoke(env: Env, tokens: Tokens): Promise<boolean>;
}

async function call<T>(label: string, url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const b = body as { error?: { message?: string } | string; error_description?: string } | null;
    const detail = typeof b?.error === 'string' ? `${b.error}${b.error_description ? `: ${b.error_description}` : ''}` : (b?.error?.message ?? `HTTP ${res.status}`);
    throw new HubError(res.status === 401 || res.status === 400 ? 'unauthorized' : 'upstream_error', `${label}: ${detail.slice(0, 200)}`, {
      hint: res.status === 400 || res.status === 401 ? 'Access may have been revoked or expired. Disconnect and connect the account again.' : 'Try again in a few minutes.',
    });
  }
  return body as T;
}

const form = (data: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

function tokensFrom(r: { access_token: string; refresh_token?: string; expires_in?: number }, keepRefresh: string | null = null): Tokens {
  return { access_token: r.access_token, refresh_token: r.refresh_token ?? keepRefresh, expires_at: Date.now() + Math.max(60, (r.expires_in ?? 3600) - 60) * 1000 };
}

// ── Gmail ───────────────────────────────────────────────────────────────────

const G_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const G_TOKEN = 'https://oauth2.googleapis.com/token';
const G_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

const gmail: Provider = {
  id: 'gmail',
  label: 'Gmail',
  scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  configured: (env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
  authorizeUrl(env, redirectUri, state, challenge) {
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID!,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: this.scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `${G_AUTH}?${q}`;
  },
  async exchange(env, code, redirectUri, verifier) {
    const r = await call<{ access_token: string; refresh_token?: string; expires_in?: number }>(
      'Google token exchange',
      G_TOKEN,
      form({ code, client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }),
    );
    return tokensFrom(r);
  },
  async refresh(env, refreshToken) {
    const r = await call<{ access_token: string; expires_in?: number }>(
      'Google token refresh',
      G_TOKEN,
      form({ refresh_token: refreshToken, client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, grant_type: 'refresh_token' }),
    );
    return tokensFrom(r, refreshToken);
  },
  async account(accessToken) {
    const r = await call<{ emailAddress: string }>('Gmail profile', `${G_API}/profile`, { headers: { authorization: `Bearer ${accessToken}` } });
    return r.emailAddress;
  },
  async listSince(accessToken, account, since, max) {
    const auth = { headers: { authorization: `Bearer ${accessToken}` } };
    const q = `in:inbox after:${Math.floor(since / 1000)}`;
    const list = await call<{ messages?: Array<{ id: string }> }>('Gmail list', `${G_API}/messages?${new URLSearchParams({ q, maxResults: '100' })}`, auth);
    const ids = (list.messages ?? []).map((m) => m.id).reverse(); // API returns newest first
    const take = ids.slice(0, max);
    const messages = await Promise.all(
      take.map(async (id) => {
        const m = await call<{ id: string; threadId: string; snippet?: string; internalDate?: string; payload?: { headers?: Array<{ name: string; value: string }> } }>(
          'Gmail message',
          `${G_API}/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
          auth,
        );
        const h = (n: string) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value ?? '';
        return {
          id: m.id,
          subject: h('subject'),
          from: h('from'),
          preview: decodeEntities(m.snippet ?? ''),
          received_at: Number(m.internalDate ?? Date.now()),
          link: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${m.threadId}`,
        };
      }),
    );
    messages.sort((a, b) => a.received_at - b.received_at);
    return { messages, more: ids.length > max };
  },
  async revoke(_env, tokens) {
    const token = tokens.refresh_token ?? tokens.access_token;
    const res = await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' });
    return res.ok;
  },
};

// ── Outlook (Microsoft Graph) ───────────────────────────────────────────────

const MS = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0/me';

const outlook: Provider = {
  id: 'outlook',
  label: 'Outlook',
  scopes: ['offline_access', 'User.Read', 'Mail.Read'],
  configured: (env) => Boolean(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET),
  authorizeUrl(env, redirectUri, state, challenge) {
    const q = new URLSearchParams({
      client_id: env.MS_CLIENT_ID!,
      redirect_uri: redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: this.scopes.join(' '),
      prompt: 'select_account',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `${MS}/authorize?${q}`;
  },
  async exchange(env, code, redirectUri, verifier) {
    const r = await call<{ access_token: string; refresh_token?: string; expires_in?: number }>(
      'Microsoft token exchange',
      `${MS}/token`,
      form({ code, client_id: env.MS_CLIENT_ID!, client_secret: env.MS_CLIENT_SECRET!, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier, scope: this.scopes.join(' ') }),
    );
    return tokensFrom(r);
  },
  async refresh(env, refreshToken) {
    const r = await call<{ access_token: string; refresh_token?: string; expires_in?: number }>(
      'Microsoft token refresh',
      `${MS}/token`,
      form({ refresh_token: refreshToken, client_id: env.MS_CLIENT_ID!, client_secret: env.MS_CLIENT_SECRET!, grant_type: 'refresh_token', scope: this.scopes.join(' ') }),
    );
    return tokensFrom(r, refreshToken);
  },
  async account(accessToken) {
    const r = await call<{ mail?: string; userPrincipalName?: string }>('Microsoft profile', `${GRAPH}?$select=mail,userPrincipalName`, { headers: { authorization: `Bearer ${accessToken}` } });
    return r.mail ?? r.userPrincipalName ?? 'outlook account';
  },
  async listSince(accessToken, _account, since, max) {
    const q = new URLSearchParams({
      $filter: `receivedDateTime ge ${new Date(since).toISOString()}`,
      $orderby: 'receivedDateTime asc',
      $top: String(max + 1),
      $select: 'id,subject,bodyPreview,from,receivedDateTime,webLink',
    });
    const r = await call<{ value: Array<{ id: string; subject?: string; bodyPreview?: string; from?: { emailAddress?: { address?: string; name?: string } }; receivedDateTime: string; webLink?: string }> }>(
      'Outlook list',
      `${GRAPH}/mailFolders/inbox/messages?${q}`,
      { headers: { authorization: `Bearer ${accessToken}`, prefer: 'outlook.body-content-type="text"' } },
    );
    const messages = r.value.slice(0, max).map((m) => ({
      id: m.id,
      subject: m.subject ?? '',
      from: m.from?.emailAddress ? `${m.from.emailAddress.name ?? ''} <${m.from.emailAddress.address ?? ''}>` : '',
      preview: m.bodyPreview ?? '',
      received_at: Date.parse(m.receivedDateTime),
      link: m.webLink ?? 'https://outlook.live.com/mail/',
    }));
    return { messages, more: r.value.length > max };
  },
  // Microsoft has no endpoint to revoke one app's consent for a personal account;
  // the dashboard links to the account's consent page instead.
  async revoke() {
    return false;
  },
};

export const providerById: Record<ProviderId, Provider> = { gmail, outlook };

export function getProvider(id: string): Provider {
  const p = providerById[id as ProviderId];
  if (!p) throw new HubError('not_found', `Unknown email provider "${id}".`, { hint: 'Use gmail or outlook.' });
  return p;
}

function decodeEntities(s: string): string {
  return s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** "Acme Careers <no-reply@careers.acme.com>" → "acme.com" (registrable-ish domain, best effort). */
export function senderDomain(from: string): string | null {
  const addr = from.match(/<([^>]+)>/)?.[1] ?? from;
  const host = addr.split('@')[1]?.trim().toLowerCase().replace(/[>\s]/g, '');
  if (!host) return null;
  const parts = host.split('.');
  const twoLevel = /^(co|com|org|net|ac|gov)\.[a-z]{2}$/.test(parts.slice(-2).join('.'));
  return parts.slice(twoLevel ? -3 : -2).join('.');
}
