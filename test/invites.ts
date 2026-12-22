// Invites, personal logins, and who may use which dashboard route.
import { admin, BASE, keys, mcp, ok, rest, section, summary } from '../scripts/lib.ts';
import { addAgent, call, dash, invite, person, sql } from './people.ts';

const join = (body: object, headers = {}) => call('/api/join', null, 'POST', body, headers);

section('Accepting an invite');
const sam = await (async () => {
  const made = await admin('/team/invites', 'POST', {});
  const [url, token] = made.body.link.split('#invite=');
  ok('link carries the token in the fragment; 72 hours by default', url === `${BASE}/` && token.length > 40 && Math.abs(Date.parse(made.body.expires_at) - Date.now() - 72 * 3_600_000) < 60_000, made.body);
  ok('only a hash is stored', !JSON.stringify((await sql([`SELECT * FROM invites`])).body).includes(token));
  const peek = await call('/api/join/check', null, 'POST', { token });
  ok('looking at an invite does not use it', peek.status === 200 && peek.body.for_user === null && (await call('/api/join/check', null, 'POST', { token })).status === 200, peek.body);
  for (const handle of ['', 'S', 'Owner', 'owner', 'dashboard', '1sam', 'sam/claude', 'a'.repeat(16)]) {
    const r = await join({ token, handle });
    if (r.status !== 400) ok(`handle "${handle}" is refused`, false, r.body);
  }
  ok('bad and reserved handles are refused; the invite still works', (await call('/api/join/check', null, 'POST', { token })).status === 200);
  const r = await join({ token, handle: ' Sam ', name: '  Sam\n Smith ' });
  ok('accept → personal key, shown once', r.status === 200 && r.body.user === 'sam' && r.body.key.startsWith('hub_login_'), r.body);
  ok('the key is stored as a hash', !JSON.stringify((await sql([`SELECT * FROM users`])).body).includes(r.body.key));
  const again = await join({ token, handle: 'kim' });
  ok('a second use → 410 invalid_invite, nobody created', again.status === 410 && again.body.error.code === 'invalid_invite' && (await sql([`SELECT COUNT(*) AS n FROM users`])).body.results[0][0].n === 2, again.body);
  const team = await dash(r.body.key, '/team');
  ok('the key signs in as that person', team.body.me === 'sam' && team.body.owner === false && team.body.people.find((p: any) => p.id === 'sam').name === 'Sam Smith', team.body);
  return { login: r.body.key as string, key: await addAgent(r.body.key, 'claude') };
})();

section('Links that must not work');
{
  const gone = async (name: string, token: string) => {
    const r = await join({ token, handle: 'eve' });
    ok(`${name} → 410`, r.status === 410 && r.body.error.code === 'invalid_invite', r.body);
  };
  await gone('unknown token', `inv_${'x'.repeat(43)}`);
  await gone('no token', '');
  const revoked = await invite();
  ok('revoke', (await admin(`/team/invites/${revoked.id}`, 'DELETE')).body.revoked === true);
  await gone('revoked', revoked.token);
  const old = await invite({ expires_hours: 1 });
  await sql([`UPDATE invites SET created_at = 1, expires_at = ?2 WHERE id = ?1`, old.id, Date.now() - 1]);
  await gone('expired', old.token);
  ok('no more than 7 days', (await admin('/team/invites', 'POST', { expires_hours: 169 })).status === 400 && (await admin('/team/invites', 'POST', { expires_hours: '5' })).status === 400);
  const taken = await invite();
  const clash = await join({ token: taken.token, handle: 'sam' });
  ok('handle already taken → 409, and the invite can still be used', clash.status === 409 && (await join({ token: taken.token, handle: 'kim' })).status === 200, clash.body);
}

section('Lost key: one-time reset');
{
  const reset = await invite({ for_user: 'sam' });
  ok('the link says whom it is for', (await call('/api/join/check', null, 'POST', { token: reset.token })).body.for_user === 'sam');
  const r = await join({ token: reset.token, handle: 'someone-else' });
  ok('gives sam a new key and creates nobody', r.body.user === 'sam' && (await sql([`SELECT 1 FROM users WHERE id = 'someone-else'`])).body.results[0].length === 0, r.body);
  ok('the old key is dead, the new one works, agents keep working', (await dash(sam.login, '/pulse')).status === 401 && (await dash(r.body.key, '/pulse')).status === 200 && (await rest('briefing', sam.key, {})).status === 200);
  sam.login = r.body.key;
  ok('no reset for the owner or for strangers', (await admin('/team/invites', 'POST', { for_user: 'owner' })).status === 404 && (await admin('/team/invites', 'POST', { for_user: 'nobody' })).status === 404);
}

section('Owner login');
{
  const t = await admin('/team');
  ok('DASHBOARD_KEY is the owner', t.body.me === 'owner' && t.body.owner === true && t.body.invites.length > 0, t.body);
  ok('invites never show their token', !JSON.stringify(t.body.invites).includes('inv_') && !JSON.stringify(t.body.invites).includes('hash'), t.body.invites[0]);
  ok('invite states: used, revoked, expired', ['used', 'revoked', 'expired'].every((s) => t.body.invites.some((i: any) => i.state === s)), t.body.invites);
  ok('anyone can change their display name', (await dash(sam.login, '/team/me', 'PUT', { name: 'Samantha' })).body.name === 'Samantha' && (await admin('/team/me', 'PUT', { name: '  ' })).status === 400);
}

section('The dashboard knows who is signed in');
{
  const o = (await admin('/pulse')).body;
  const s = (await dash(sam.login, '/pulse')).body;
  ok('owner', o.me === 'owner' && o.owner === true && o.team === true, o);
  ok('teammate, with everyone’s names', s.me === 'sam' && s.owner === false && s.team === true && s.people.find((p: any) => p.id === 'sam')?.name === 'Samantha' && s.people.some((p: any) => p.id === 'owner'), s);
  ok('names carry nothing else', s.people.every((p: any) => Object.keys(p).join() === 'id,name'), s.people);
  ok('the owner can still list aliases', (await admin('/aliases')).body.ok === true);
}

section('What a teammate may not do');
{
  const S = sam.login;
  const routes: Array<[string, string, object?]> = [
    ['/team/invites', 'POST', {}], ['/team/invites/i_x', 'DELETE'], ['/team/people/kim/remove', 'POST'],
    ['/email', 'GET'], ['/email/gmail/connect', 'POST'], ['/email/x/sync', 'POST'], ['/email/x/auto', 'PUT', { auto: true }], ['/email/x', 'DELETE'], ['/email/preview', 'POST', {}],
    ['/aliases', 'GET'], ['/aliases', 'PUT', { alias: 'a', canonical: 'b' }], ['/aliases/coke', 'DELETE'], ['/purge', 'POST', { topic: 't' }], ['/reindex', 'POST'], ['/action/1', 'DELETE'],
  ];
  const got = await Promise.all(routes.map(async ([p, m, b]) => [`${m} ${p}`, (await dash(S, p, m, b)).status] as const));
  ok(`${routes.length} owner-only routes → 403`, got.every(([, s]) => s === 403), got.filter(([, s]) => s !== 403));
  ok('no invites in a teammate’s team view', (await dash(S, '/team')).body.invites.length === 0);
  ok('an agent key is not a dashboard login, a login is not an agent key', (await dash(sam.key, '/team')).status === 401 && (await rest('briefing', S, {})).status === 401);
}

section('Agents per person');
{
  const S = sam.login;
  const list = await dash(S, '/agents');
  ok('a teammate sees only their own agents', list.body.agents.length === 1 && list.body.agents[0].name === 'claude' && list.body.agents[0].key_masked.startsWith('hub_claude_••'), list.body);
  ok('the owner sees only theirs', (await admin('/agents')).body.agents.map((a: any) => a.name).sort().join() === 'chatgpt,claude,n8n');
  ok('same name twice for one person → 409', (await dash(S, '/agents', 'POST', { name: 'claude' })).status === 409);
  const owners = await rest('briefing', keys.HUB_KEY_CLAUDE, {});
  const rot = await dash(S, '/agents/claude/rotate', 'POST');
  ok('rotating sam’s claude leaves the owner’s claude alone', rot.status === 200 && owners.status === 200 && (await rest('briefing', keys.HUB_KEY_CLAUDE, {})).status === 200 && (await rest('briefing', sam.key, {})).status === 401 && (await rest('briefing', rot.body.key, {})).body.result.for_agent === 'claude', rot.body);
  sam.key = rot.body.key;
  ok('works over MCP', (await mcp(`${BASE}/mcp/${sam.key}`, 'tools/list')).body.result.tools.length === 9);
  ok('someone else’s agent can’t be touched', (await dash(S, '/agents/n8n/rotate', 'POST')).status === 404 && (await dash(S, '/agents/n8n/revoke', 'POST')).status === 404 && (await admin('/agents/sam%2Fclaude/rotate', 'POST')).status === 404);
  await addAgent(S, 'temp');
  ok('revoke, then delete', (await dash(S, '/agents/temp', 'DELETE')).status === 409 && (await dash(S, '/agents/temp/revoke', 'POST')).body.revoked === true && (await dash(S, '/agents/temp', 'DELETE')).body.deleted === 'temp');
}

section('Removing a person');
{
  const lee = await person('lee');
  const reset = await invite({ for_user: 'lee' });
  await rest('log', lee.key, { target: 'email:acme:lee-did-it', status: 'done' });
  ok('remove', (await admin('/team/people/lee/remove', 'POST')).body.removed === 'lee');
  ok('login, agent key and open reset link are dead at once', (await dash(lee.login, '/pulse')).status === 401 && (await rest('briefing', lee.key, {})).status === 401 && (await join({ token: reset.token })).status === 410);
  ok('what they did stays blocked', (await rest('claim', keys.HUB_KEY_CLAUDE, { target: 'email:acme:lee-did-it' })).body.result.reason === 'done');
  const next = await invite();
  ok('the handle is never handed out again', (await join({ token: next.token, handle: 'lee' })).status === 409);
  ok('the owner can’t be removed', (await admin('/team/people/owner/remove', 'POST')).status === 404);
}

process.exit(summary());
