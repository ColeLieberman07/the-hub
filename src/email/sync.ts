/**
 * Read new inbox messages for one connection, classify them, and write what's
 * worth keeping as items or memories under the agent "email". Stored per
 * email: the extracted fact, the sender's domain, the date and a link back.
 * Never the body.
 */
import { logMany, type LogInput, type LogStatus } from '../core/actions';
import { HubError, toHubError } from '../core/errors';
import { remember, type Kind } from '../core/memory';
import { findSensitive } from '../core/sensitive';
import { readSchema } from '../core/schema';
import { OWNER } from '../core/team';
import { bumpRev } from '../core/util';
import type { Env, HubContext } from '../env';
import { BATCH, classifyBatch, shouldSkip, type Extraction } from './classify';
import { decryptJson, encryptJson } from './crypto';
import { getProvider, senderDomain, type MailMeta, type Tokens } from './providers';

export const EMAIL_AGENT = 'email';
/** Messages read per sync (provider + model calls stay well under Worker subrequest limits). */
export const MAX_PER_SYNC = 20;
/** How far back the first sync looks. */
export const FIRST_SYNC_DAYS = 7;

export interface ConnectionRow {
  id: string;
  provider: string;
  account: string;
  tokens: string;
  auto_sync: number;
  connected_at: number;
  last_sync_at: number | null;
  last_sync_result: string | null;
}

export interface SyncSummary {
  read: number;
  kept: number;
  skipped: number;
  more: boolean;
  at: string;
  error?: string;
}

export async function sha256Short(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function slug(text: string, max = 40): string {
  return (
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/, '') || 'unknown'
  );
}

/** Email belongs to the owner: what it finds is theirs, and private like the rest. */
export async function emailCtx(env: Env, waitUntil: HubContext['waitUntil']): Promise<HubContext> {
  return { env, caller: { agent: EMAIL_AGENT, keyId: `${EMAIL_AGENT}:oauth`, user: OWNER, owner: true }, ...(await readSchema(env.DB)), now: Date.now(), waitUntil };
}

/** The "email" agent shows up in the agent manager; it has no key (it only writes from inside the Worker). */
export async function ensureEmailAgent(env: Env): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO agents (name, color, status, key_hash, created_at, key_created_at, source) VALUES (?1, '#0EA5E9', 'active', NULL, ?2, ?2, 'dashboard') ON CONFLICT(name) DO NOTHING`,
  )
    .bind(EMAIL_AGENT, now)
    .run();
}

/** A valid access token, refreshing (and re-storing, encrypted) when it's about to expire. */
async function accessToken(env: Env, conn: ConnectionRow): Promise<string> {
  const provider = getProvider(conn.provider);
  let tokens = await decryptJson<Tokens>(env, conn.tokens);
  if (tokens.expires_at > Date.now() + 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new HubError('unauthorized', 'Access expired and there is no refresh token.', { hint: 'Disconnect and connect the account again.' });
  tokens = await provider.refresh(env, tokens.refresh_token);
  await env.DB.prepare('UPDATE email_connections SET tokens = ?2 WHERE id = ?1').bind(conn.id, await encryptJson(env, tokens)).run();
  return tokens.access_token;
}

const ITEM_PLAN: Partial<Record<Extraction['category'], { verb: string; status: LogStatus; topic: string }>> = {
  application: { verb: 'apply', status: 'done', topic: 'job-search' },
  rejection: { verb: 'apply', status: 'failed', topic: 'job-search' },
  booking: { verb: 'book', status: 'done', topic: 'travel' },
  receipt: { verb: 'buy', status: 'done', topic: 'purchases' },
};

const TOPICS = new Set(['job-search', 'travel', 'purchases', 'school', 'finance']);

interface Kept {
  msg: MailMeta;
  key: string;
  domain: string | null;
  x: Extraction;
  target?: string;
  memoryId?: string;
}

/** Item notes come from a template, so they read the same whatever the model's phrasing. */
function itemNote(k: Kept): string {
  const what = k.x.item || 'unnamed';
  const when = k.x.date ? `, ${k.x.date}` : '';
  const via = ` (email from ${k.domain ?? 'unknown sender'}, ${new Date(k.msg.received_at).toISOString().slice(0, 10)})`;
  switch (k.x.category) {
    case 'application':
      return `Application submitted: ${what} at ${k.x.org}${via}.`;
    case 'rejection':
      return `Application unsuccessful: ${what} at ${k.x.org}${via}.`;
    case 'booking':
      return `Booking confirmed: ${what} with ${k.x.org}${when}${via}.`;
    default:
      return `Purchase: ${what} from ${k.x.org}${via}.`;
  }
}

/** Write one batch of extractions. Items go in one log_many call; facts become memories. */
async function store(ctx: HubContext, kept: Kept[]): Promise<void> {
  const logs: Array<{ k: Kept; input: LogInput }> = [];
  const mems: Kept[] = [];
  for (const k of kept) {
    const plan = ITEM_PLAN[k.x.category];
    if (plan) {
      const item = slug(k.x.item || k.x.date || k.key, 48);
      k.target = `${plan.verb}:${slug(k.x.org, 40)}:${item}`;
      logs.push({ k, input: { target: k.target, status: plan.status, topic: plan.topic, note: itemNote(k).slice(0, 280) } });
    } else {
      mems.push(k);
    }
  }
  if (logs.length) {
    const results = await logMany(ctx, logs.map((l) => l.input));
    results.forEach((r, i) => {
      // A refused stage change (say, a rejection for an item already marked done) is kept as a fact instead.
      if (!r.ok) {
        logs[i]!.k.target = undefined;
        mems.push(logs[i]!.k);
      }
    });
  }
  for (const k of mems) {
    const kind: Kind = k.x.category === 'deadline' || (k.x.category === 'interview' && k.x.date) ? 'deadline' : 'fact';
    const topic = k.x.category === 'interview' || k.x.category === 'rejection' || k.x.category === 'application' ? 'job-search' : TOPICS.has(k.x.topic ?? '') ? k.x.topic! : 'general';
    const date = new Date(k.msg.received_at).toISOString().slice(0, 10);
    const fact = `${k.x.fact.replace(/\.$/, '')}${k.x.date && !k.x.fact.includes(k.x.date) ? ` (${k.x.date})` : ''}. Source: email from ${k.domain ?? 'unknown sender'}, ${date}.`;
    try {
      const r = await remember(ctx, { fact, topic, kind });
      k.memoryId = r.memory.id;
    } catch (e) {
      console.warn(JSON.stringify({ level: 'warn', msg: 'email fact not stored', code: toHubError(e).code }));
    }
  }
}

export async function syncConnection(env: Env, waitUntil: HubContext['waitUntil'], id: string): Promise<SyncSummary> {
  const conn = await env.DB.prepare('SELECT * FROM email_connections WHERE id = ?1').bind(id).first<ConnectionRow>();
  if (!conn) throw new HubError('not_found', 'No such email connection.');
  const provider = getProvider(conn.provider);
  const ctx = await emailCtx(env, waitUntil);
  const startedAt = Date.now();
  const summary: SyncSummary = { read: 0, kept: 0, skipped: 0, more: false, at: new Date(startedAt).toISOString() };

  try {
    const token = await accessToken(env, conn);
    const since = conn.last_sync_at ?? startedAt - FIRST_SYNC_DAYS * 86_400_000;
    const { messages, more } = await provider.listSince(token, conn.account, since, MAX_PER_SYNC);
    summary.more = more;

    // Drop messages already read in an earlier sync.
    const keyed = await Promise.all(messages.map(async (m) => ({ m, key: await sha256Short(`${conn.id}:${m.id}`) })));
    const seen = new Set<string>();
    if (keyed.length) {
      const { results } = await env.DB.prepare(
        `SELECT message_key FROM email_seen WHERE connection_id = ?1 AND message_key IN (${keyed.map((_, i) => `?${i + 2}`).join(',')})`,
      )
        .bind(conn.id, ...keyed.map((k) => k.key))
        .all<{ message_key: string }>();
      for (const r of results) seen.add(r.message_key);
    }
    const fresh = keyed.filter((k) => !seen.has(k.key));
    summary.read = fresh.length;

    const candidates = fresh
      .map(({ m, key }) => ({ m, key, input: { domain: senderDomain(m.from), subject: m.subject, preview: m.preview } }))
      .filter((c) => {
        const skip = shouldSkip(c.input);
        if (skip) summary.skipped++;
        return !skip;
      });

    const kept: Kept[] = [];
    for (let i = 0; i < candidates.length; i += BATCH) {
      const batch = candidates.slice(i, i + BATCH);
      const found = await classifyBatch(env, batch.map((c) => c.input));
      found.forEach((x, j) => {
        if (!x) return;
        // Never store anything the secrets filter objects to.
        if (findSensitive(`${x.fact} ${x.org} ${x.item}`)) {
          summary.skipped++;
          return;
        }
        const c = batch[j]!;
        kept.push({ msg: c.m, key: c.key, domain: c.input.domain, x });
      });
    }

    await store(ctx, kept);
    summary.kept = kept.filter((k) => k.target || k.memoryId).length;

    const now = Date.now();
    const stmts: D1PreparedStatement[] = fresh.map(({ key }) =>
      env.DB.prepare('INSERT OR IGNORE INTO email_seen (connection_id, message_key, seen_at) VALUES (?1, ?2, ?3)').bind(conn.id, key, now),
    );
    for (const k of kept) {
      if (!k.target && !k.memoryId) continue;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO email_facts (connection_id, message_key, category, fact, sender_domain, email_date, link, target, memory_id, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        ).bind(conn.id, k.key, k.x.category, k.x.fact, k.domain, k.msg.received_at, k.msg.link, k.target ?? null, k.memoryId ?? null, now),
      );
    }
    // Next sync starts after the newest message read; when there's more, from the last one handled.
    const nextSince = more && messages.length ? messages[messages.length - 1]!.received_at : startedAt;
    stmts.push(env.DB.prepare('UPDATE email_connections SET last_sync_at = ?2, last_sync_result = ?3 WHERE id = ?1').bind(conn.id, nextSince, JSON.stringify(summary)));
    stmts.push(bumpRev(env.DB));
    await env.DB.batch(stmts);
    return summary;
  } catch (e) {
    const err = toHubError(e);
    summary.error = err.message;
    await env.DB.prepare('UPDATE email_connections SET last_sync_result = ?2 WHERE id = ?1').bind(conn.id, JSON.stringify(summary)).run();
    throw err;
  }
}

/** Hourly cron: sync every connection set to automatic. One failing account doesn't stop the others. */
export async function syncAllAuto(env: Env, waitUntil: HubContext['waitUntil']): Promise<void> {
  const { results } = await env.DB.prepare('SELECT id FROM email_connections WHERE auto_sync = 1').all<{ id: string }>();
  for (const { id } of results) {
    try {
      const s = await syncConnection(env, waitUntil, id);
      console.log(JSON.stringify({ level: 'info', msg: 'email sync', id, ...s }));
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'email sync failed', id, error: toHubError(e).message }));
    }
  }
}
