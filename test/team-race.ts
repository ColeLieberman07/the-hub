// 20 people at the same instant, each with an agent called "claude". Every request is held at
// the gate (worker.ts) until all 20 are about to write.
import { BASE, keys, ok, rest, section, summary, type Res } from '../scripts/lib.ts';
import { call, invite, person, share, sql } from './people.ts';

const N = 20;
const ROUNDS = 5;
const run = Date.now().toString(36);
const people = await Promise.all(Array.from({ length: N }, (_, i) => person(`p${i + 1}`)));
let volleys = 0;
const volley = (path: string, body: (i: number) => object, key: (i: number) => string | null = (i) => people[i]!.key, batch = 2): Promise<Res[]> => {
  const gate = `${run}-${++volleys}/${N}/${batch}`;
  return Promise.all(Array.from({ length: N }, (_, i) => call(path, key(i), 'POST', body(i), { 'x-test-gate': gate })));
};
const won = (rs: Res[]) => rs.filter((r) => r.body?.result?.claimed === true);
const lost = (rs: Res[]) => rs.filter((r) => r.status === 200 && r.body?.result?.claimed === false);
const events = async (like: string) => (await sql([`SELECT status, user_id FROM actions WHERE target LIKE ?1`, like])).body.results[0] as Array<{ status: string; user_id: string }>;

section(`${N} people, all "claude", same item`);
for (let r = 1; r <= ROUNDS; r++) {
  const target = `email:same-${run}-${r}:jane`;
  const rs = await volley('/api/v1/claim', () => ({ target, topic: `private-${r}` }));
  const ev = await events(target);
  ok(`round ${r}: 1 winner, ${N - 1} refused, one event per person`, won(rs).length === 1 && lost(rs).length === N - 1 && ev.filter((e) => e.status === 'claimed').length === 1 && new Set(ev.map((e) => e.user_id)).size === N, { won: won(rs).length, other: rs.find((x) => x.status !== 200)?.body });
}

section(`${N} people, same contact or link, ${N} private item names`);
for (let r = 1; r <= ROUNDS; r++) {
  for (const kind of ['contact', 'link']) {
    const entity = `${kind}-${run}-${r}`;
    const rs = await volley('/api/v1/claim', (i) => (kind === 'contact' ? { target: `email:${entity}:name-${i}`, contact: `jane.${run}.${r}@x.test` } : { target: `apply:${entity}:name-${i}`, url: `https://jobs.test/${run}/${r}` }));
    // Every response may name the item it asked about, and no other.
    const leaks = rs.filter((x, i) => [...JSON.stringify(x.body).matchAll(/name-(\d+)/g)].some((m) => Number(m[1]) !== i));
    ok(`round ${r}, ${kind}: 1 winner, ${N - 1} refused, no one else’s item name shown`, won(rs).length === 1 && lost(rs).length === N - 1 && leaks.length === 0, { won: won(rs).length, leak: leaks[0]?.body, other: rs.find((x) => x.status !== 200)?.body });
  }
}

section(`${N} people log done at once, no claim`);
for (let r = 1; r <= ROUNDS; r++) {
  const target = `buy:done-${run}-${r}:lamp`;
  const rs = await volley('/api/v1/log', (i) => ({ target, status: 'done', receipt: `receipt-${i}` }));
  const first = rs.filter((x) => x.status === 200 && !x.body.result.already_done);
  const others = rs.filter((x) => x.body?.result?.already_done?.private === true && x.body.result.already_done.receipt === null);
  ok(`round ${r}: 1 recorded, ${N - 1} ALREADY DONE without the winner’s receipt`, first.length === 1 && others.length === N - 1, { first: first.length, others: others.length });
}

section(`${N} accept the same invite`);
for (let r = 1; r <= ROUNDS; r++) {
  const { token } = await invite();
  const rs = await volley('/api/join', (i) => ({ token, handle: `inv${r}-${i}` }), () => null, 1);
  const made = (await sql([`SELECT id FROM users WHERE id LIKE ?1`, `inv${r}-%`])).body.results[0];
  const key = rs.find((x) => x.status === 200)?.body.key;
  ok(`round ${r}: 1 person, ${N - 1} × 410, and the winner’s key works`, rs.filter((x) => x.status === 200).length === 1 && rs.filter((x) => x.status === 410).length === N - 1 && made.length === 1 && (await call('/api/admin/pulse', key)).status === 200, { statuses: rs.map((x) => x.status), made });
}

section(`${N} invites, same handle; ${N} uses of one reset link`);
for (let r = 1; r <= ROUNDS; r++) {
  const tokens = await Promise.all(Array.from({ length: N }, () => invite()));
  const rs = await volley('/api/join', (i) => ({ token: tokens[i]!.token, handle: `one${r}` }), () => null, 1);
  ok(`round ${r}: 1 gets the handle, ${N - 1} × 409`, rs.filter((x) => x.status === 200).length === 1 && rs.filter((x) => x.status === 409).length === N - 1, rs.map((x) => x.status));
  const { token } = await invite({ for_user: `one${r}` });
  const rr = await volley('/api/join', () => ({ token }), () => null, 1);
  const keysOut = rr.filter((x) => x.status === 200).map((x) => x.body.key as string);
  ok(`round ${r}: reset gives exactly 1 working key`, keysOut.length === 1 && (await call('/api/admin/pulse', keysOut[0]!)).status === 200, rr.map((x) => x.status));
}

section('Unsharing while others read');
{
  const C = keys.HUB_KEY_CLAUDE;
  await rest('log', C, { target: 'build:flip:item', status: 'done', topic: 'flip', note: 'flip-note' });
  await rest('remember', C, { fact: 'flip-fact is shared for now.', topic: 'flip', kind: 'fact' });
  const read = (i: number) => call(['/api/v1/briefing?topic=flip', '/api/v1/recent?limit=50', '/api/v1/check?target=build:flip:item', '/api/v1/recall?q=flip-fact'][i % 4]!, people[i % N]!.key);
  const shows = (r: Res) => /flip-note|flip-fact is/.test(JSON.stringify(r.body));
  let during = 0;
  let after = 0;
  let sharedReads = 0;
  for (let r = 0; r < 10; r++) {
    await share(keys.DASHBOARD_KEY, 'flip');
    sharedReads += (await Promise.all([0, 3].map(read))).filter(shows).length;
    const racing = Array.from({ length: N }, (_, i) => read(i));
    await share(keys.DASHBOARD_KEY, 'flip', false);
    after += (await Promise.all(Array.from({ length: N }, (_, i) => read(i)))).filter(shows).length;
    during += (await Promise.all(racing)).filter((x) => x.status !== 200).length;
  }
  ok('visible while shared', sharedReads === 20, sharedReads);
  ok('no failed reads during the switch', during === 0, during);
  ok(`0 of ${10 * N} reads that started after unsharing show anything`, after === 0, after);
}

section('The event log after all those races');
{
  const [[n]] = (await sql([`SELECT (SELECT COUNT(*) FROM actions) AS actions, (SELECT COUNT(*) FROM events WHERE source = 'actions') AS events,
    (SELECT COUNT(*) FROM actions a JOIN events e ON e.source = 'actions' AND e.source_id = CAST(a.id AS TEXT) AND e.person = a.user_id AND e.outcome = a.status AND e.subject = a.target) AS same`])).body.results as Array<Array<{ actions: number; events: number; same: number }>>;
  ok(`exactly one event per action, same person, item and outcome (${n!.actions})`, n!.actions > 0 && n!.events === n!.actions && n!.same === n!.actions, n);
}

console.log(`against ${BASE}`);
process.exit(summary());
