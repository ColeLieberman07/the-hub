// An in-memory Salesforce for tests: the token endpoint and just enough of the REST
// API for src/crm/salesforce.ts. It answers only the host the test secrets name.
export const FAKE_ORG = '00Dxx0000001gEREAY';
export const FAKE_HOST = 'https://hub-test.my.salesforce.com';

export interface FakePerson {
  id: string;
  type: 'contact' | 'lead';
  email: string;
  name: string;
  owner: string;
  status?: string;
  converted?: boolean;
}
export interface FakeTask {
  Id: string;
  WhoId: string;
  Subject: string;
  Status: string;
  ActivityDate: string;
  Description?: string;
}

/**
 * ok; hang (no answer); hang_after_create (a Task is made, the answer never comes);
 * error (500); busy (429); limit (403 REQUEST_LIMIT_EXCEEDED); refuse_login;
 * other_org (signs in to a different org); bad_instance (token names a foreign host).
 */
export type Mode = 'ok' | 'hang' | 'hang_after_create' | 'error' | 'busy' | 'limit' | 'refuse_login' | 'other_org' | 'bad_instance';

export interface FakeState {
  mode: Mode;
  people: FakePerson[];
  tasks: FakeTask[];
  usage: { used: number; max: number };
  orgType: string;
  /** The next API request is answered 401, as for an expired token. */
  expireNext: boolean;
  tokens: number;
  requests: Array<{ method: string; path: string; soql: string }>;
}

const fresh = (): FakeState => ({ mode: 'ok', people: [], tasks: [], usage: { used: 1, max: 15000 }, orgType: 'Developer Edition', expireNext: false, tokens: 0, requests: [] });
export let fake = fresh();
export const resetFake = (patch: Partial<FakeState> = {}) => (fake = { ...fresh(), ...patch });

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'sforce-limit-info': `api-usage=${fake.usage.used}/${fake.usage.max}` } });
const hang = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
const unquote = (s: string) => s.replace(/\\(.)/g, '$1');

function select(soql: string): { records: unknown[] } {
  if (soql.includes('FROM Organization')) return { records: [{ OrganizationType: fake.orgType }] };
  if (soql.includes('FROM Task WHERE Subject LIKE')) {
    const wanted = unquote(soql.match(/LIKE '%((?:\\.|[^'])*)%'/)![1]!);
    return { records: fake.tasks.filter((t) => t.Subject.includes(wanted)).map((t) => ({ Id: t.Id })) };
  }
  const type = soql.includes('FROM Lead') ? 'lead' : 'contact';
  const email = unquote(soql.match(/WHERE Email = '((?:\\.|[^'\\])*)'/)![1]!);
  const hideOurs = soql.includes("NOT Subject LIKE '%[hub-ref:%'");
  const records = fake.people
    .filter((p) => p.type === type && p.email.toLowerCase() === email.toLowerCase() && !(type === 'lead' && p.converted))
    .map((p) => ({
      Id: p.id,
      Name: p.name,
      Status: p.status ?? null,
      Owner: { Name: p.owner },
      Tasks: { records: fake.tasks.filter((t) => t.WhoId === p.id && !(hideOurs && t.Subject.includes('[hub-ref:'))).map((t) => ({ ActivityDate: t.ActivityDate, CompletedDateTime: null, CreatedDate: null })) },
    }));
  return { records };
}

export async function fakeSalesforce(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  if (u.origin !== FAKE_HOST) throw new Error(`the fake Salesforce was asked for ${u.origin}`);
  if (fake.mode === 'hang') return hang(init.signal);
  if (u.pathname === '/services/oauth2/token') {
    fake.tokens++;
    if (fake.mode === 'refuse_login') return Response.json({ error: 'invalid_client', error_description: 'secret-echo-must-not-be-kept' }, { status: 400 });
    const org = fake.mode === 'other_org' ? '00Dyy0000009zZZEAY' : FAKE_ORG;
    return Response.json({ access_token: `fake-access-token-${fake.tokens}`, instance_url: fake.mode === 'bad_instance' ? 'https://evil.example.com' : FAKE_HOST, id: `https://login.salesforce.com/id/${org}/005xx0000012345` });
  }
  const soql = u.searchParams.get('q') ?? '';
  const path = u.pathname.replace(/^\/services\/data\/v[\d.]+/, '');
  const body = init.body ? JSON.parse(init.body as string) : null;
  fake.requests.push({ method: init.method ?? 'GET', path, soql: soql || (body?.compositeRequest ?? []).map((r: { url: string }) => decodeURIComponent(r.url.split('?q=')[1]!)).join('\n') });
  if (fake.expireNext) {
    fake.expireNext = false;
    return json([{ errorCode: 'INVALID_SESSION_ID', message: 'expired' }], 401);
  }
  if (fake.mode === 'error') return json([{ errorCode: 'UNKNOWN_EXCEPTION', message: 'jane@example.com secret-echo-must-not-be-kept' }], 500);
  if (fake.mode === 'busy') return json([], 429);
  if (fake.mode === 'limit') return json([{ errorCode: 'REQUEST_LIMIT_EXCEEDED', message: 'TotalRequests Limit exceeded' }], 403);
  if (path === '/query') return json(select(soql));
  if (path === '/composite') {
    return json({ compositeResponse: (body.compositeRequest as Array<{ referenceId: string; url: string }>).map((r) => ({ referenceId: r.referenceId, httpStatusCode: 200, body: select(decodeURIComponent(r.url.split('?q=')[1]!)) })) });
  }
  if (path === '/sobjects/Task' && init.method === 'POST') {
    const task = { Id: `00Txx${String(fake.tasks.length + 1).padStart(10, '0')}`, ...(body as Omit<FakeTask, 'Id'>) };
    fake.tasks.push(task);
    if (fake.mode === 'hang_after_create') return hang(init.signal);
    return json({ id: task.Id, success: true }, 201);
  }
  if (path === '/sobjects/Contact' && init.method === 'POST') {
    const made = body as { LastName: string; Email: string };
    const id = `003new${fake.people.length + 1}`;
    fake.people.push({ id, type: 'contact', email: made.Email, name: made.LastName, owner: 'Run As' });
    return json({ id, success: true }, 201);
  }
  const gone = path.match(/^\/sobjects\/(Task|Contact)\/(\w+)$/);
  if (gone && init.method === 'DELETE') {
    if (gone[1] === 'Task') fake.tasks = fake.tasks.filter((t) => t.Id !== gone[2]);
    else fake.people = fake.people.filter((p) => p.id !== gone[2]);
    return new Response(null, { status: 204 });
  }
  return json([{ errorCode: 'NOT_FOUND' }], 404);
}
