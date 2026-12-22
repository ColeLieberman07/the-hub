// The trigger that keeps person_items current, on real local D1. Every status, with and
// without a step, a topic and an agent, after every earlier state: the event must always be
// written, and person_items must match an independent model of the rules.
import { ok, section, summary } from '../scripts/lib.ts';
import { sql } from './people.ts';

const STATUSES = ['claimed', 'found', 'shortlisted', 'in_progress', 'done', 'failed', 'dismissed', 'released', 'refused', 'reopened'];
type Row = { topic: string | null; state: string; agent: string | null; updated_at: number };
type Ev = { user: string; target: string; agent: string; status: string; topic: string | null; step: string | null; at: number };

/** What the item should look like after an event, written from the rules and not from the SQL. */
function model(prev: Row | undefined, e: Ev): Row | undefined {
  if (e.status === 'refused' || e.step !== null) return prev;
  if (!prev) return e.status === 'released' || e.status === 'reopened' ? undefined : { topic: e.topic, state: e.status, agent: e.agent, updated_at: e.at };
  const topic = e.topic ?? prev.topic;
  const stage = ['found', 'shortlisted', 'dismissed'].includes(e.status);
  if (prev.state === 'done' && stage) return { ...prev, topic };
  if ((prev.state === 'shortlisted' || prev.state === 'dismissed') && e.status === 'found') return { ...prev, topic };
  return { topic, state: e.status, agent: e.agent, updated_at: e.at };
}

const insert = (e: Ev): [string, ...unknown[]] => [
  `INSERT INTO actions (target, agent, source_key, status, created_at, topic, step, user_id) VALUES (?1, ?2, 'k', ?3, ?4, ?5, ?6, ?7)`,
  e.target, e.agent, e.status, e.at, e.topic, e.step, e.user,
];
const expected = new Map<string, Row>();
const events: Ev[] = [];
let at = 1000;
function add(e: Omit<Ev, 'at'>): void {
  const ev = { ...e, at: ++at };
  events.push(ev);
  const k = `${ev.user} ${ev.target}`;
  const next = model(expected.get(k), ev);
  if (next) expected.set(k, next);
}

let n = 0;
for (const first of [null, ...STATUSES]) {
  for (const status of STATUSES) {
    for (const step of [null, 'follow-up-1']) {
      for (const topic of [null, 'new-topic']) {
        for (const agent of ['', 'claude', 'sam/claude']) {
          for (const firstTopic of first ? [null, 'old-topic'] : [null]) {
            const user = agent.startsWith('sam/') ? 'sam' : 'owner';
            const target = `t:x:${++n}`;
            if (first) add({ user, target, agent: 'first', status: first, topic: firstTopic, step: null });
            add({ user, target, agent, status, topic, step });
          }
        }
      }
    }
  }
}

/** All person_items rows as "user target" → row. */
async function actual(): Promise<Map<string, Row>> {
  const r = await sql([`SELECT * FROM person_items`]);
  return new Map((r.body.results[0] as Array<Row & { user_id: string; target: string }>).map((x) => [`${x.user_id} ${x.target}`, { topic: x.topic, state: x.state, agent: x.agent, updated_at: x.updated_at }]));
}
const same = (a?: Row, b?: Row) => JSON.stringify(a && [a.topic, a.state, a.agent, a.updated_at]) === JSON.stringify(b && [b.topic, b.state, b.agent, b.updated_at]);
async function compare(name: string): Promise<void> {
  const got = await actual();
  const bad = [...new Set([...got.keys(), ...expected.keys()])].filter((k) => !same(got.get(k), expected.get(k)));
  ok(`${name}: person_items matches the model (${expected.size} rows)`, bad.length === 0, bad.slice(0, 3).map((k) => ({ k, got: got.get(k), expected: expected.get(k), events: events.filter((e) => `${e.user} ${e.target}` === k) })));
}
async function write(list: Ev[]): Promise<string[]> {
  const errors: string[] = [];
  for (let i = 0; i < list.length; i += 100) {
    const r = await sql(...list.slice(i, i + 100).map(insert));
    if (!r.body.ok) errors.push(r.body.error);
  }
  return errors;
}

section(`Every status × step × topic × agent × earlier state (${n} items, ${events.length} events)`);
{
  const errors = await write(events);
  ok('every event is written', errors.length === 0, errors);
  const count = (await sql([`SELECT COUNT(*) AS n FROM actions`])).body.results[0][0].n;
  ok(`the log holds all ${events.length} events`, count === events.length, count);
  await compare('one event after another');
}

section('Long random histories');
{
  let seed = 42;
  const pick = <T>(xs: T[]): T => xs[(seed = (seed * 1103515245 + 12345) % 2147483648) % xs.length]!;
  const from = events.length;
  for (let i = 0; i < 3000; i++) {
    const user = pick(['owner', 'sam', 'kim']);
    add({ user, target: `r:x:${pick([...Array(40).keys()])}`, agent: user === 'owner' ? 'claude' : `${user}/claude`, status: pick(STATUSES), topic: pick([null, 'a', 'b']), step: pick([null, null, null, 's-1']) });
  }
  const errors = await write(events.slice(from));
  ok('3000 random events are written', errors.length === 0, errors);
  await compare('3 people on the same 40 items');
}

section('Writes the table itself refuses');
{
  const before = JSON.stringify([...(await actual())]);
  const total = async () => (await sql([`SELECT COUNT(*) AS n FROM actions`])).body.results[0][0].n;
  const count = await total();
  const bad = (cols: string, vals: string) => sql([`INSERT INTO actions (target, source_key, created_at, ${cols}) VALUES ('bad:x:y', 'k', 1, ${vals})`]);
  const noAgent = await bad('status, agent', `'found', NULL`);
  ok('agent NULL: refused by the column rule from 0001, not by the trigger', noAgent.body.error?.includes('actions.agent'), noAgent.body);
  const status = await bad('status, agent', `'bogus', 'claude'`);
  ok('unknown status: refused by the CHECK', status.body.error?.includes('CHECK'), status.body);
  const mixed = await sql(insert({ user: 'owner', target: 'bad:x:y', agent: 'claude', status: 'found', topic: null, step: null, at: 1 }), [`INSERT INTO actions (target, agent, source_key, status, created_at) VALUES ('bad:x:y', 'claude', 'k', 'bogus', 1)`]);
  ok('a failed transaction leaves neither event nor item', !mixed.body.ok && (await total()) === count && JSON.stringify([...(await actual())]) === before, mixed.body);
}

section('The previous Worker version writes');
{
  const r = await sql([`INSERT INTO actions (target, agent, source_key, status, created_at, topic) VALUES ('old:x:y', 'claude', 'k', 'found', 5, 't')`], [`SELECT * FROM person_items WHERE target = 'old:x:y'`]);
  ok('without user_id the event and the item are the owner’s', r.body.ok && r.body.results[1].length === 1 && r.body.results[1][0].user_id === 'owner' && r.body.results[1][0].state === 'found', r.body);
}

process.exit(summary());
