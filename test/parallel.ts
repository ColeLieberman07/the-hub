// 20 real HTTP requests at the same instant against wrangler dev, each from a
// different agent. Whatever they race on, exactly one may win.
import { Agent, request } from 'node:http';
import { admin, BASE, ok, rest, section, summary, type Res } from '../scripts/lib.ts';

const N = 20;
const ROUNDS = 5;
const run = Date.now().toString(36);
const agents = await Promise.all(
  Array.from({ length: N }, async (_, i) => {
    const name = `racer-${i + 1}`;
    const r = await admin('/agents', 'POST', { name });
    if (!r.body?.key) throw new Error(JSON.stringify(r));
    return { name, key: r.body.key as string };
  }),
);
await Promise.all(agents.map((a) => rest('check', a.key, { target: 'email:warm:up' })));
console.log(`${N} simultaneous requests per round, ${ROUNDS} rounds, against ${BASE}`);

const pool = new Agent({ keepAlive: true, maxSockets: N });
/**
 * N requests on N open connections. Each one is sent except for the last byte
 * of its body, so the Worker has all of them in hand and waiting; then the last
 * bytes go out together. Plain fetch() calls get handled one after another.
 */
async function volley(body: (i: number) => unknown, tool = 'claim', key = (i: number) => agents[i]!.key): Promise<Res[]> {
  const sent = Array.from({ length: N }, (_, i) => {
    const payload = Buffer.from(JSON.stringify(body(i)));
    const req = request(`${BASE}/api/v1/${tool}`, { method: 'POST', agent: pool, headers: { 'content-type': 'application/json', 'content-length': payload.length, 'x-hub-key': key(i) } });
    const done = new Promise<Res>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
    });
    req.write(payload.subarray(0, -1));
    return { fire: () => req.end(payload.subarray(-1)), done };
  });
  await new Promise((r) => setTimeout(r, 150));
  sent.forEach((s) => s.fire());
  return Promise.all(sent.map((s) => s.done));
}
const won = (rs: Res[]) => rs.filter((r) => r.body?.result?.claimed === true);
const lost = (rs: Res[]) => rs.filter((r) => r.status === 200 && r.body?.result?.status === 'refused');
const eventsFor = async (entity: string) => (await rest('recent', agents[0]!.key, { limit: 100, target_prefix: `email:${entity}:` })).body.result.actions as Array<{ status: string; agent: string }>;
const count = (ev: Array<{ status: string }>, s: string) => ev.filter((e) => e.status === s).length;

section(`${N} agents, same target`);
for (let r = 1; r <= ROUNDS; r++) {
  const entity = `same-${run}-${r}`;
  const rs = await volley(() => ({ target: `email:${entity}:jane-intro` }));
  const ev = await eventsFor(entity);
  ok(`round ${r}: 1 winner, ${N - 1} refused; log has 1 claimed, ${N - 1} refused`, won(rs).length === 1 && lost(rs).length === N - 1 && count(ev, 'claimed') === 1 && count(ev, 'refused') === N - 1, { won: won(rs).length, lost: lost(rs).length, other: rs.find((x) => x.status !== 200)?.body });
}

section(`${N} agents, same contact, ${N} different item names`);
let inDatabase = 0;
for (let r = 1; r <= ROUNDS; r++) {
  const entity = `contact-${run}-${r}`;
  const person = `jane.${run}.${r}@acme.test`;
  const rs = await volley((i) => ({ target: `email:${entity}:name-${i}`, contact: i % 2 ? person : person.toUpperCase() }));
  const ev = await eventsFor(entity);
  ok(`round ${r}: 1 winner, ${N - 1} refused; log has 1 claimed, ${N - 1} refused`, won(rs).length === 1 && lost(rs).length === N - 1 && count(ev, 'claimed') === 1 && count(ev, 'refused') === N - 1, { won: won(rs).length, lost: lost(rs).length, other: rs.find((x) => x.status !== 200)?.body });
  // Losers that weren't renamed beforehand got past the lookup: the database transaction itself stopped them.
  inDatabase += lost(rs).filter((x) => !x.body.result.resolution?.matched_contact).length;
  // The losers retry under their own names after the winner is done: still blocked, now with the receipt.
  const w = won(rs)[0]!;
  const winner = agents[rs.indexOf(w)]!;
  await rest('log', winner.key, { target: w.body.result.target, status: 'done', receipt: `msg-${r}` });
  const again = await volley((i) => ({ target: `email:${entity}:name-${i}`, contact: person }));
  ok(`round ${r}: all ${N} retries after done → ALREADY DONE with the receipt`, again.every((x) => x.body?.result?.claimed === false && x.body.result.already_done?.receipt === `msg-${r}` && x.body.summary.includes(`ALREADY DONE by ${winner.name}`)), again.find((x) => x.body?.result?.already_done?.receipt !== `msg-${r}`)?.body);
}

ok(`the requests really overlapped: ${inDatabase}/${ROUNDS * (N - 1)} losers were stopped inside the transaction`, inDatabase > 0);

section(`${N} agents, same link, ${N} different item names`);
for (let r = 1; r <= ROUNDS; r++) {
  const entity = `link-${run}-${r}`;
  const url = `https://jobs.example.test/${run}/${r}`;
  const rs = await volley((i) => ({ target: `apply:${entity}:name-${i}`, url }));
  const again = await volley((i) => ({ target: `apply:${entity}:name-${i}`, url }));
  const holder = won(rs)[0]?.body.result.target;
  ok(`round ${r}: 1 winner; retries by the losers stay refused`, won(rs).length === 1 && won(again).length === 1 && won(again)[0]!.body.result.renewed === true && won(again)[0]!.body.result.target === holder, { first: won(rs).length, again: won(again).length });
}

section(`${N} agents log done at once, no claim`);
for (let r = 1; r <= ROUNDS; r++) {
  const entity = `done-${run}-${r}`;
  const rs = await volley((i) => ({ target: `email:${entity}:jane-intro`, status: 'done', receipt: `r-${i}` }), 'log');
  const first = rs.filter((x) => x.status === 200 && !x.body.result.already_done);
  const kept = first[0]?.body.result.receipt;
  ok(`round ${r}: 1 recorded, ${N - 1} ALREADY DONE with the first receipt`, first.length === 1 && rs.filter((x) => x.body?.result?.already_done?.receipt === kept).length === N - 1, { first: first.length, bad: rs.find((x) => x.status !== 200)?.body });
}

section(`One agent retries the same claim ${N} times at once`);
for (let r = 1; r <= ROUNDS; r++) {
  const rs = await volley(() => ({ target: `email:retry-${run}-${r}:jane-intro` }), 'claim', () => agents[0]!.key);
  const clean = rs.filter((x) => x.body?.result?.claimed === true && !x.body.result.outcome_unknown);
  ok(`round ${r}: 1 clean claim, ${N - 1} told to verify first`, clean.length === 1 && rs.filter((x) => x.body?.result?.outcome_unknown === true).length === N - 1, { clean: clean.length });
}

pool.destroy();
process.exit(summary());
