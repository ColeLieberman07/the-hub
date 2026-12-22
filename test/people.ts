// Teammates for tests: invite → accept → login key → agent keys.
import { admin, BASE, type Res } from '../scripts/lib.ts';

export async function call(path: string, key: string | null, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
/** Dashboard API with any login key. */
export const dash = (key: string, path: string, method = 'GET', body?: unknown) => call(`/api/admin${path}`, key, method, body);
export const sql = (...list: Array<[string, ...unknown[]]>) => call('/api/test/sql', null, 'POST', list);

export async function invite(body: object = {}): Promise<{ id: string; token: string }> {
  const r = await admin('/team/invites', 'POST', body);
  if (!r.body?.link) throw new Error(JSON.stringify(r));
  return { id: r.body.id, token: r.body.link.split('#invite=')[1] };
}

export interface Person {
  handle: string;
  login: string;
  key: string;
}
/** A teammate with one agent, by default also called "claude". */
export async function person(handle: string, agent = 'claude'): Promise<Person> {
  const { token } = await invite();
  const joined = await call('/api/join', null, 'POST', { token, handle, name: handle });
  if (!joined.body?.key) throw new Error(JSON.stringify(joined));
  return { handle, login: joined.body.key, key: await addAgent(joined.body.key, agent) };
}
export async function addAgent(login: string, name: string): Promise<string> {
  const r = await dash(login, '/agents', 'POST', { name });
  if (!r.body?.key) throw new Error(JSON.stringify(r));
  return r.body.key;
}
export const share = (login: string, topic: string, shared = true) => dash(login, `/team/topics/${topic}`, 'PUT', { shared });
