// One running Worker while the database is migrated and rolled back underneath it.
import { readFileSync } from 'node:fs';
import { admin, keys, ok, rest, section, summary } from '../scripts/lib.ts';
import { openDb } from './db.ts';
import { call, dash, person } from './people.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const db = openDb();
const run = (file: string) => db.exec(`BEGIN IMMEDIATE;\n${read(file)}\nCOMMIT;`);
const C = keys.HUB_KEY_CLAUDE;
const G = keys.HUB_KEY_CHATGPT;

async function works(name: string): Promise<void> {
  const t = `email:compat:${name}`;
  const c = await rest('claim', C, { target: t, topic: 'compat' });
  const r = await rest('claim', G, { target: t });
  const d = await rest('log', C, { target: t, status: 'done', receipt: `r-${name}` });
  const again = await rest('claim', G, { target: t });
  const m = await rest('remember', C, { fact: `Compat fact ${name}.`, topic: 'compat', kind: 'fact' });
  const b = await rest('briefing', G, { topic: 'compat' });
  const s = await admin('/snapshot');
  ok(`${name}: claim, block, done, receipt, fact, briefing and dashboard work`, c.body.result?.claimed === true && r.body.result?.held_by === 'claude' && d.body.result?.logged === true && again.body.result?.already_done?.receipt === `r-${name}` && m.body.result?.stored === true && b.body.summary?.includes(`done ${t}`) && b.body.summary.includes(`Compat fact ${name}.`) && s.body?.ok === true, { c: c.body, d: d.body, b: b.body, s: s.status });
}

/** Keeps logging while the schema changes; counts what was accepted. */
async function during(change: () => void): Promise<{ sent: number; failed: number; lost: number }> {
  let stop = false;
  let sent = 0;
  let failed = 0;
  const accepted: string[] = [];
  const writer = async (w: number) => {
    while (!stop) {
      const target = `t:busy-${w}:n-${Date.now().toString(36)}-${++sent}`;
      const r = await rest('log', C, { target, status: 'done', topic: 'busy' });
      if (r.status === 200) accepted.push(target);
      else failed++;
    }
  };
  const writers = [1, 2, 3, 4].map(writer);
  await new Promise((r) => setTimeout(r, 300));
  change();
  await new Promise((r) => setTimeout(r, 300));
  stop = true;
  await Promise.all(writers);
  const has = db.prepare(`SELECT (SELECT COUNT(*) FROM actions WHERE target = ?1 AND status = 'done') = 1 AND (SELECT state FROM ledger WHERE target = ?1) = 'done' AND (SELECT state FROM claims WHERE target = ?1) = 'done' AS complete`);
  return { sent, failed, lost: accepted.filter((t) => (has.get(t) as { complete: number }).complete !== 1).length };
}

const unmatched = () =>
  (db.prepare(`SELECT (SELECT COUNT(*) FROM actions) - (SELECT COUNT(*) FROM events WHERE source = 'actions')
      + (SELECT COUNT(*) FROM memories) - (SELECT COUNT(*) FROM events WHERE source = 'memories' AND outcome <> 'forgotten') AS n`).get() as { n: number }).n;

section('Schema 0011, then rolled back, then migrated again');
await works('crm-1');
for (const [step, [what, file]] of ([['rollback', 'rollback/0011_connectors.sql'], ['migration', 'migrations/0011_connectors.sql'], ['rollback', 'rollback/0011_connectors.sql']] as const).entries()) {
  const r = await during(() => run(file));
  ok(`${what} under load: every accepted write complete (${r.sent} sent, ${r.failed} told to retry)`, r.lost === 0 && r.failed < 5, r);
  await works(`crm-${step + 2}`);
}

section('Schema 0010, then rolled back, then migrated again');
await works('events-1');
const without = await during(() => run('rollback/0010_events.sql'));
ok(`rollback under load: every accepted write complete (${without.sent} sent, ${without.failed} told to retry)`, without.lost === 0 && without.failed < 5, without);
await works('events-off');
{
  const none = await admin('/audit');
  const feed = (await admin('/snapshot')).body.events as Array<{ kind: string; subject: string }>;
  ok('without 0010: the audit says what to do, the feed still shows work items', none.status === 412 && none.body.error.hint.includes('db:migrate') && feed.some((e) => e.kind === 'item' && e.subject === 'email:compat:events-off'), none.body);
}
const again = await during(() => run('migrations/0010_events.sql'));
ok(`migration under load: every accepted write complete (${again.sent} sent, ${again.failed} told to retry)`, again.lost === 0 && again.failed < 5, again);
await works('events-2');
ok('every action and fact has its event, whatever happened in between', unmatched() === 0, unmatched());
run('rollback/0010_events.sql');

section('Schema 0009, then rolled back, then migrated again');
await works('new-1');
const back = await during(() => run('rollback/0009_team.sql'));
ok(`rollback under load: every accepted write complete (${back.sent} sent, ${back.failed} told to retry)`, back.lost === 0 && back.failed < 5, back);
await works('old');
{
  const none = await admin('/team');
  ok('team routes say what to do', none.status === 412 && none.body.error.hint.includes('db:migrate'), none.body);
  ok('joining is off', (await call('/api/join', null, 'POST', { token: 'x', handle: 'sam' })).status === 412);
}
const forth = await during(() => run('migrations/0009_team.sql'));
ok(`migration under load: every accepted write complete (${forth.sent} sent, ${forth.failed} told to retry)`, forth.lost === 0 && forth.failed < 5, forth);
await works('new-2');
{
  const b = await rest('briefing', G, { topic: 'compat' });
  ok('items from before, between and after are all known', ['new-1', 'old', 'new-2'].every((n) => b.body.summary.includes(`done email:compat:${n}`)), b.body.summary);
  const gap = db.prepare(`SELECT COUNT(*) AS n FROM claims c LEFT JOIN person_items p ON p.target = c.target AND p.user_id = 'owner' WHERE p.target IS NULL OR p.state <> c.state OR p.topic IS NOT c.topic`).get() as { n: number };
  ok('person_items agrees with claims for every item', gap.n === 0, gap);
}

section('Rolled back with a teammate on board');
{
  const sam = await person('sam');
  await rest('log', sam.key, { target: 'email:compat:sams', status: 'done', topic: 'sams-topic', note: 'sams-note', receipt: 'sams-receipt' });
  await rest('log', sam.key, { target: 'email:compat:sams-mail', status: 'done', contact: 'sams-contact@x.test' });
  await rest('remember', sam.key, { fact: 'sams-fact is private.', topic: 'sams-topic', kind: 'preference' });
  run('rollback/0009_team.sql');
  ok('sam’s key and login stop working', (await rest('briefing', sam.key, {})).status === 401 && (await dash(sam.login, '/pulse')).status === 401);
  const all = JSON.stringify([(await rest('briefing', C, {})).body, (await rest('recent', C, { limit: 100 })).body, (await rest('recall', C, { include_history: true })).body, (await admin('/snapshot')).body, (await rest('check', C, { target: 'email:compat:sams' })).body]);
  const clash = await rest('claim', C, { target: 'email:compat:sams-mail', contact: 'other@x.test' });
  ok('none of sam’s notes, facts, topics, receipts or contacts turn up in the owner’s', !/sams-(note|receipt|fact|topic|contact)/.test(all + JSON.stringify(clash.body)), clash.body);
  ok('the person sam emailed stays blocked under any item name', (await rest('claim', C, { target: 'email:compat:any', contact: 'sams-contact@x.test' })).body.result.reason === 'done');
  ok('what sam did stays blocked', (await rest('claim', C, { target: 'email:compat:sams' })).body.result.reason === 'done');
}

process.exit(summary());
