/**
 * Salesforce: OAuth client credentials (an External Client App with a run-as user),
 * Contacts and unconverted Leads by exact email, finished Tasks.
 *
 * Only type imports, so scripts/salesforce-smoke.ts can load this file in plain Node.
 * Nothing Salesforce answers is logged or kept in an error.
 */
import type { Env } from '../env';
import type { CrmAdapter, CrmCall, CrmRecord } from './types';

const API = '/services/data/v62.0';
/** In the subject of every Task the hub writes: finds it again, and leaves it out of "recent activity". */
const MARK = '[hub-ref:';

/** Replaced by tests with an in-memory Salesforce. */
export const transport = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) };

export class SalesforceError extends Error {
  readonly code: 'auth' | 'limit' | 'error';
  constructor(code: 'auth' | 'limit' | 'error', what: string) {
    super(`Salesforce ${what}`);
    this.code = code;
  }
}

/** Only an org's own https My Domain ever receives the client secret or a token. */
export function orgOrigin(raw: string | undefined): string {
  let url: URL | null = null;
  try {
    url = new URL(raw ?? '');
  } catch {
    /* refused below */
  }
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || !url.hostname.endsWith('.my.salesforce.com')) {
    throw new SalesforceError('auth', 'address is not an https My Domain');
  }
  return url.origin;
}

/** 15- and 18-character forms of an id name the same org. */
const sameOrg = (a: string, b: string) => a.length >= 15 && a.slice(0, 15) === b.slice(0, 15);

interface Session {
  token: string;
  instance: string;
  orgId: string;
}

/** Tokens live here and nowhere else: never stored, gone with the isolate. */
const sessions = new Map<string, Session>();
export const forgetSessions = () => sessions.clear();

const cacheKey = (env: Env) => `${env.SF_LOGIN_URL} ${env.SF_CLIENT_ID}`;

async function session(call: CrmCall): Promise<Session> {
  const { env } = call;
  const cached = sessions.get(cacheKey(env));
  if (cached && sameOrg(cached.orgId, env.SF_ORG_ID!)) return cached;
  const res = await transport.fetch(`${orgOrigin(env.SF_LOGIN_URL)}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SF_CLIENT_ID!, client_secret: env.SF_CLIENT_SECRET! }).toString(),
    redirect: 'manual',
    signal: call.signal,
  });
  if (!res.ok) throw new SalesforceError(res.status === 429 ? 'limit' : res.status >= 500 ? 'error' : 'auth', `refused the sign-in (${res.status})`);
  const body = (await res.json().catch(() => null)) as { access_token?: string; instance_url?: string; id?: string } | null;
  // The identity URL ends in /id/<org id>/<user id>.
  const orgId = body?.id?.match(/\/id\/([A-Za-z0-9]{15,18})\//)?.[1];
  if (!body?.access_token || !orgId) throw new SalesforceError('auth', 'sent no token');
  if (!sameOrg(orgId, env.SF_ORG_ID!)) throw new SalesforceError('auth', 'signed in to a different org than SF_ORG_ID');
  const out = { token: body.access_token, instance: orgOrigin(body.instance_url), orgId };
  sessions.set(cacheKey(env), out);
  return out;
}

function failure(status: number, body: unknown): SalesforceError {
  const codes = (Array.isArray(body) ? body : []).map((e) => (e as { errorCode?: unknown }).errorCode);
  if (status === 429 || codes.includes('REQUEST_LIMIT_EXCEEDED')) return new SalesforceError('limit', 'limit reached');
  return new SalesforceError(status === 401 || status === 403 ? 'auth' : 'error', `answered ${status}`);
}

/** One API request, with a new token and one more try when the old one has expired. */
export async function api<T>(call: CrmCall, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const s = await session(call);
    const res = await transport.fetch(`${s.instance}${API}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${s.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      redirect: 'manual',
      signal: call.signal,
    });
    const usage = res.headers.get('sforce-limit-info')?.match(/api-usage=(\d+)\/(\d+)/);
    if (usage) call.usage = { used: Number(usage[1]), max: Number(usage[2]) };
    if (res.status === 401 && attempt === 0) {
      sessions.delete(cacheKey(call.env));
      continue;
    }
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) throw failure(res.status, body);
    return body as T;
  }
}

/** A value inside a quoted SOQL string. */
const quoted = (v: string) => v.replace(/[\x00-\x1f]/g, '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
/** The same inside LIKE, where % and _ are wildcards. */
const liked = (v: string) => quoted(v).replace(/[%_]/g, '\\$&');
const query = (soql: string) => `/query?q=${encodeURIComponent(soql)}`;

interface SfTask {
  ActivityDate: string | null;
  CompletedDateTime: string | null;
  CreatedDate: string | null;
}
interface SfPerson {
  Id: string;
  Name: string | null;
  Status?: string | null;
  Owner: { Name: string | null } | null;
  Tasks: { records: SfTask[] } | null;
}

/** When a finished task happened: its date, unless that is still ahead. */
function when(t: SfTask, now: number): number {
  for (const raw of [t.ActivityDate, t.CompletedDateTime, t.CreatedDate]) {
    const at = raw ? Date.parse(raw) : NaN;
    if (at <= now) return at;
  }
  return 0;
}

const TASKS = `(SELECT ActivityDate, CompletedDateTime, CreatedDate FROM Tasks WHERE IsClosed = true AND (NOT Subject LIKE '%${MARK}%') ORDER BY ActivityDate DESC NULLS LAST LIMIT 5)`;

export const salesforce: CrmAdapter = {
  name: 'salesforce',
  label: 'Salesforce',
  configured: (env) => Boolean(env.SF_LOGIN_URL && env.SF_CLIENT_ID && env.SF_CLIENT_SECRET && env.SF_ORG_ID),

  async check(call) {
    // A fresh sign-in, so the test says whether the secrets work now.
    sessions.delete(cacheKey(call.env));
    const r = await api<{ records: Array<{ OrganizationType: string | null }> }>(call, query('SELECT OrganizationType FROM Organization'));
    return { orgId: (await session(call)).orgId, orgType: r.records[0]?.OrganizationType ?? null };
  },

  async find(call, email) {
    const where = `Email = '${quoted(email)}'`;
    const soql = {
      contact: `SELECT Id, Name, Owner.Name, ${TASKS} FROM Contact WHERE ${where} ORDER BY CreatedDate LIMIT 10`,
      lead: `SELECT Id, Name, Status, Owner.Name, ${TASKS} FROM Lead WHERE ${where} AND IsConverted = false ORDER BY CreatedDate LIMIT 10`,
    };
    // Both queries as one request against the API allowance.
    const r = await api<{ compositeResponse: Array<{ referenceId: 'contact' | 'lead'; httpStatusCode: number; body: unknown }> }>(call, '/composite', {
      method: 'POST',
      body: { compositeRequest: Object.entries(soql).map(([referenceId, q]) => ({ method: 'GET', referenceId, url: `${API}${query(q)}` })) },
    });
    const now = Date.now();
    return r.compositeResponse.flatMap((part): CrmRecord[] => {
      if (part.httpStatusCode >= 300) throw failure(part.httpStatusCode, part.body);
      return (part.body as { records: SfPerson[] }).records.map((p) => ({
        id: p.Id,
        type: part.referenceId,
        name: p.Name,
        owner: p.Owner?.Name ?? null,
        status: p.Status ?? null,
        lastActivityAt: Math.max(0, ...(p.Tasks?.records ?? []).map((t) => when(t, now))) || null,
      }));
    });
  },

  async write(call, record, entry) {
    const done = new Date(entry.doneAt).toISOString();
    const r = await api<{ id: string }>(call, '/sobjects/Task', {
      method: 'POST',
      body: {
        WhoId: record.id,
        Subject: `${entry.target.slice(0, 200)} ${MARK}${entry.ref}]`,
        Status: 'Completed',
        ActivityDate: done.slice(0, 10),
        Description: `Done by ${entry.person} (${entry.agent}) at ${done}.\nReceipt: ${entry.receipt}`,
      },
    });
    return r.id;
  },

  async findWritten(call, ref) {
    const r = await api<{ records: Array<{ Id: string }> }>(call, query(`SELECT Id FROM Task WHERE Subject LIKE '%${liked(`${MARK}${ref}]`)}%' LIMIT 1`));
    return r.records[0]?.Id ?? null;
  },
};
