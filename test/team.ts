// Privacy and attribution. Everything the owner keeps private contains the word
// "canary"; every response a teammate ever gets is searched for it.
import { admin, BASE, keys, mcp, ok, rest, section, summary, type Res } from '../scripts/lib.ts';
import { openDb } from './db.ts';
import { addAgent, dash, person, share, sql } from './people.ts';

const C = keys.HUB_KEY_CLAUDE;
const sam = await person('sam');
const kim = await person('kim');
const samGpt = await addAgent(sam.login, 'chatgpt');
const db = openDb();
const expire = (target: string) => {
  db.prepare(`UPDATE ledger SET expires_at = 1000 WHERE target = ? AND state = 'in_progress'`).run(target);
  db.prepare(`UPDATE claims SET expires_at = 1000 WHERE target = ? AND state IN ('claimed','in_progress')`).run(target);
};

/** Everything teammates received, to be searched for private words. */
const heard: string[] = [];
const keep = (r: Res): Res => (heard.push(JSON.stringify(r.body)), r);
const as = (key: string, tool: string, body: object = {}) => rest(tool, key, body).then(keep);
const asDash = (login: string, path: string, method = 'GET', body?: unknown) => dash(login, path, method, body).then(keep);
const leaked = () => heard.filter((t) => /canary/i.test(t));

const secret = {
  topic: 'canary-topic',
  done: 'email:acme:intro',
  held: 'book:porter:trip',
  found: 'research:acme:paper',
  hiddenName: 'apply:acme:canary-name',
  hiddenEmail: 'email:acme:canary-person',
};

section('The owner works in a private topic');
{
  await rest('claim', C, { target: secret.done, topic: secret.topic, note: 'canary-claim-note', contact: 'canary@person.test' });
  await rest('log', C, { target: secret.done, status: 'done', topic: secret.topic, note: 'canary-note', receipt: 'canary-receipt', url: 'https://canary.test/private' });
  await rest('claim', C, { target: secret.done, step: 'follow-up-1', topic: secret.topic, note: 'canary-step-note' });
  await rest('log', C, { target: secret.done, step: 'follow-up-1', status: 'done', receipt: 'canary-step-receipt' });
  await rest('claim', C, { target: secret.held, topic: secret.topic, note: 'canary-hold-note' });
  await rest('log', C, { target: secret.found, status: 'found', topic: secret.topic, note: 'canary-found-note', url: 'https://papers.test/1' });
  await rest('log', C, { target: secret.hiddenName, status: 'done', topic: secret.topic, receipt: 'canary-receipt-2', url: 'https://jobs.test/42' });
  await rest('log', C, { target: secret.hiddenEmail, status: 'done', topic: secret.topic, receipt: 'canary-receipt-3', contact: 'jane@people.test' });
  await rest('log', C, { target: 'write:acme:no-topic', status: 'in_progress', note: 'canary without a topic' });
  const facts = await Promise.all(['preference', 'decision', 'deadline', 'fact', 'contact'].map((kind) => rest('remember', C, { fact: `The canary ${kind} mentions aisle seats.`, topic: secret.topic, kind })));
  ok('recorded', facts.every((f) => f.body.result.stored) && facts[0]!.body.result.memory.user === 'owner', facts[0]!.body);
}
const canaryFact = (await rest('recall', C, { topic: secret.topic })).body.result.memories[0].id as string;

section('Duplicates of private work are blocked, saying only who and when');
{
  const c = await as(sam.key, 'claim', { target: secret.done });
  ok('done: REFUSED, by owner/claude, details private', c.body.result.claimed === false && c.body.result.reason === 'done' && c.body.result.already_done.by === 'owner/claude' && !!c.body.result.already_done.at && c.body.result.already_done.private === true && c.body.result.already_done.receipt === null && c.body.summary.includes('ALREADY DONE by owner/claude') && c.body.summary.includes('details are private'), c.body);
  const l = await as(sam.key, 'log', { target: secret.done, status: 'done', receipt: 'mine' });
  ok('log done: ALREADY DONE, without the note', l.body.result.already_done.private === true && l.body.result.already_found.note === null, l.body);
  const f = await as(sam.key, 'log', { target: secret.done, status: 'failed' });
  ok('log failed: 409', f.status === 409, f.body);
  const s = await as(sam.key, 'claim', { target: secret.done, step: 'follow-up-1' });
  ok('a done step too', s.body.result.reason === 'done' && s.body.result.already_done.private === true, s.body);
  const h = await as(sam.key, 'claim', { target: secret.held });
  ok('held: REFUSED with holder and time', h.body.result.reason === 'held' && h.body.result.held_by === 'owner/claude' && !!h.body.result.held_until, h.body);
  for (const status of ['found', 'done', 'in_progress', 'released']) {
    const r = await as(sam.key, 'log', { target: secret.held, status });
    ok(`held: log ${status} → 409`, r.status === 409, r.body);
  }
  const link = await as(sam.key, 'claim', { target: 'apply:acme:other-name', url: 'https://jobs.test/42' });
  ok('same link under another name: REFUSED, the private name is not given away', link.body.result.reason === 'done' && link.body.result.target === 'apply:acme:other-name' && link.body.result.already_done.recorded_as === undefined && link.body.summary.includes('under another name'), link.body);
  await as(sam.key, 'log', { target: 'apply:acme:third-name', status: 'found', url: 'https://jobs.test/42' });
  const trick = await as(sam.key, 'claim', { target: 'apply:acme:third-name', url: 'https://jobs.test/42' });
  ok('recording the link first is no way around it', trick.body.result.claimed === false && trick.body.result.reason === 'done', trick.body);
  const mail = await as(sam.key, 'claim', { target: 'email:acme:hello-jane', contact: 'Jane@people.test' });
  ok('same contact under another name: REFUSED, name hidden', mail.body.result.reason === 'done' && !mail.body.result.resolution, mail.body);
  const other = await as(sam.key, 'claim', { target: secret.done, contact: 'bob@people.test' });
  ok('item name used for someone else: says so without the address', other.body.result.claimed === false && other.body.summary.includes('different contact'), other.body);
  const err = await as(sam.key, 'log', { target: secret.done, status: 'done', contact: 'bob@people.test' });
  ok('…also in the log error', err.status === 409 && err.body.error.details.contact === null, err.body);
  const many = await as(sam.key, 'log_many', { items: [{ target: secret.done, status: 'done' }, { target: secret.held, status: 'done' }, { target: secret.found, status: 'found' }] });
  ok('log_many: same rules', many.body.result.items[0].already_done.private === true && many.body.result.items[1].ok === false && many.body.result.items[2].ok === true, many.body);
}

section('Private stages are not reported at all');
{
  const c = await as(kim.key, 'check', { target: secret.found });
  ok('found by the owner: looks free to a teammate', c.body.result.state === 'free' && c.body.result.holder === null && c.body.result.history.length === 0, c.body);
  const d = await as(kim.key, 'check', { target: secret.done });
  ok('done: state, who and when; private; no history, steps or topic', d.body.result.state === 'done' && d.body.result.holder === 'owner/claude' && d.body.result.private === true && d.body.result.can_claim === false && d.body.result.history.length === 0 && !d.body.result.steps && d.body.result.topic === null && !d.body.result.receipt, d.body);
}

section('Every way a teammate can read');
{
  for (const who of [sam, kim]) {
    for (const body of [{}, { topic: secret.topic }, { topic: 'other' }]) await as(who.key, 'briefing', body);
    for (const body of [{}, { topic: secret.topic }, { q: 'aisle seats' }, { q: 'preference mentions aisle' }, { q: 'aisle', include_history: true }, { include_history: true }, { q: 'zzz' }]) await as(who.key, 'recall', body);
    for (const body of [{ limit: 100 }, { topic: secret.topic }, { agent: 'claude' }, { agent: 'owner/claude' }, { status: 'done' }, { target_prefix: 'email:' }]) await as(who.key, 'recent', body);
    for (const t of [...Object.values(secret).filter((x) => x.includes(':') && !x.includes('canary')), 'write:acme:no-topic']) {
      await as(who.key, 'check', { target: t });
      await asDash(who.login, `/target/${encodeURIComponent(t)}`);
    }
    await as(who.key, 'check', { target: 'apply:acme:x', url: 'https://jobs.test/42' });
    for (const p of ['/pulse', '/snapshot', '/agents', '/team', '/aliases', '/search?q=aisle%20seats', `/memory/${canaryFact}`, '/audit?limit=200', '/audit?person=owner', '/summary', '/settings']) await asDash(who.login, p);
    heard.push(await (await fetch(`${BASE}/api/admin/audit/export`, { headers: { authorization: `Bearer ${who.login}` } })).text());
    const m = await mcp(`${BASE}/mcp/${who.key}`, 'tools/call', { name: 'briefing', arguments: { topic: secret.topic } });
    heard.push(JSON.stringify(m.body).replaceAll(`topic=${secret.topic}`, '').replaceAll(`KNOWN ${secret.topic}`, '').replaceAll(`"topic":"${secret.topic}"`, ''));
  }
  // A briefing repeats the topic it was asked for; that is the caller's own word.
  const own = heard.map((t) => t.replaceAll(`topic=${secret.topic}`, '').replaceAll(`KNOWN ${secret.topic}`, '').replace(`"topic":"${secret.topic}"`, ''));
  const bad = own.filter((t) => /canary/i.test(t));
  ok(`${heard.length} responses, none with anything private`, bad.length === 0, bad[0]);
  heard.length = 0;
  const forget = await as(sam.key, 'forget', { id: canaryFact });
  const replace = await as(sam.key, 'remember', { fact: 'Something new.', topic: 'x', kind: 'fact', replaces_id: canaryFact });
  const never = await as(sam.key, 'forget', { id: 'm_zzzzzzzz' });
  ok('a private fact looks like one that doesn’t exist', forget.status === 404 && replace.status === 404 && forget.body.error.message.replace(canaryFact, '') === never.body.error.message.replace('m_zzzzzzzz', ''), forget.body);
  // No "canary" here: sam's own copy may show up in sam's responses later on.
  await rest('remember', C, { fact: 'The spare key is under the blue pot.', topic: secret.topic, kind: 'fact' });
  const same = await as(sam.key, 'remember', { fact: 'The SPARE key is under the blue pot.', topic: 'x', kind: 'fact' });
  ok('storing the same sentence doesn’t reveal the owner’s copy', same.body.result.stored === true && same.body.result.duplicate_of === undefined && same.body.result.warnings.length === 0, same.body);
  heard.length = 0;
}

section('A teammate’s work does not disturb the owner’s');
{
  await rest('log', C, { target: 'buy:shop:lamp', status: 'dismissed', topic: 'home', note: 'too bright' });
  await as(sam.key, 'log', { target: 'buy:shop:lamp', status: 'found', topic: 'office' });
  await as(sam.key, 'log', { target: 'buy:shop:lamp', status: 'shortlisted', topic: 'office', note: 'nice' });
  const o = await rest('briefing', C, { topic: 'home' });
  ok('owner: still dismissed, in their own topic', o.body.summary.split('\n').includes('dismissed buy:shop:lamp'), o.body.summary);
  const s = await as(sam.key, 'briefing', { topic: 'office' });
  ok('sam: shortlisted, in sam’s topic', s.body.summary.split('\n').includes('shortlisted buy:shop:lamp'), s.body.summary);
  const c = await rest('check', C, { target: 'buy:shop:lamp' });
  ok('owner’s check shows only their own history', c.body.result.state === 'dismissed' && c.body.result.topic === 'home' && c.body.result.history.length === 1, c.body);
  await as(sam.key, 'claim', { target: 'buy:shop:lamp' });
  await as(sam.key, 'log', { target: 'buy:shop:lamp', status: 'released' });
  const after = await rest('check', C, { target: 'buy:shop:lamp' });
  ok('…also after sam tried and gave up', after.body.result.state === 'dismissed' && after.body.result.topic === 'home', after.body);
  ok('a dismissed item is reopened per person', (await dash(sam.login, '/target/buy%3Ashop%3Alamp/reopen', 'POST', {})).status === 409 && (await admin('/target/buy%3Ashop%3Alamp/reopen', 'POST', {})).body.ok === true);
}

section('Taking over a private failed email keeps the address private');
{
  const t = 'email:acme:retry';
  await rest('log', C, { target: t, status: 'failed', topic: secret.topic, contact: 'canary2@person.test' });
  ok('sam may try it', (await as(sam.key, 'claim', { target: t })).body.result.claimed === true);
  const r = await as(sam.key, 'claim', { target: t, contact: 'bob@people.test' });
  ok('the block on the contact stays, the address isn’t shown', r.body.result.claimed === false && r.body.summary.includes('different contact') && leaked().length === 0, r.body);
  const s = await as(sam.key, 'check', { target: t });
  ok('nor the owner’s topic', s.body.result.topic === null && leaked().length === 0, s.body);
}

section('Unknown outcomes of private attempts still warn');
{
  const t = 'buy:shop:printer';
  await rest('claim', C, { target: t, topic: secret.topic, note: 'canary' });
  expire(t);
  const c = await as(sam.key, 'claim', { target: t });
  ok('takeover: outcome_unknown, who and when', c.body.result.claimed === true && c.body.result.outcome_unknown === true && c.body.result.previous_attempt.by === 'owner/claude' && c.body.summary.includes('VERIFY BEFORE ACTING') && leaked().length === 0, c.body);
}

section('Same agent name, different people');
{
  const t = 'email:acme:same-name';
  ok('owner’s claude claims', (await rest('claim', C, { target: t })).body.result.claimed === true);
  const s = await as(sam.key, 'claim', { target: t });
  ok('sam’s claude is someone else', s.body.result.claimed === false && s.body.result.held_by === 'owner/claude', s.body);
  ok('…and can’t release it', (await as(sam.key, 'log', { target: t, status: 'released' })).status === 409);
  await rest('log', C, { target: t, status: 'released' });
  const again = await as(sam.key, 'claim', { target: t });
  ok('after release sam holds it as "claude"', again.body.result.claimed === true && (await as(sam.key, 'check', { target: t })).body.result.holder === 'claude', again.body);
  const o = await rest('claim', C, { target: t });
  ok('the owner sees sam/claude', o.body.result.held_by === 'sam/claude', o.body);
  ok('sam’s other agent is blocked too', (await as(samGpt, 'claim', { target: t })).body.result.held_by === 'claude');
  const rows = (await sql([`SELECT DISTINCT agent, user_id FROM actions WHERE target = ?1 ORDER BY agent`, t], [`SELECT holder_agent, user_id FROM claims WHERE target = ?1`, t], [`SELECT holder_agent, user_id FROM ledger WHERE target = ?1`, t])).body.results;
  ok('events, claims and ledger record person and agent', JSON.stringify(rows) === JSON.stringify([[{ agent: 'claude', user_id: 'owner' }, { agent: 'sam/chatgpt', user_id: 'sam' }, { agent: 'sam/claude', user_id: 'sam' }], [{ holder_agent: 'sam/claude', user_id: 'sam' }], [{ holder_agent: 'sam/claude', user_id: 'sam' }]]), rows);
  await as(sam.key, 'remember', { fact: 'Sam likes window seats.', topic: 'trips', kind: 'preference' });
  const f = (await sql([`SELECT source_agent, user_id FROM memories WHERE fact = 'Sam likes window seats.'`])).body.results[0];
  ok('facts too', JSON.stringify(f) === JSON.stringify([{ source_agent: 'sam/claude', user_id: 'sam' }]), f);
}

section('Sharing one topic');
{
  heard.length = 0;
  await rest('log', C, { target: 'build:site:header', status: 'done', topic: 'site', note: 'shared header note', receipt: 'pr-1' });
  await rest('log', C, { target: 'build:site:footer', status: 'in_progress', topic: 'site', note: 'half way' });
  await rest('remember', C, { fact: 'The site uses Preact.', topic: 'site', kind: 'decision' });
  await rest('remember', C, { fact: 'Prefer short commit messages.', topic: 'site', kind: 'preference' });
  await rest('remember', C, { fact: 'The site launches on May 1.', topic: 'site', kind: 'deadline' });
  const before = await as(sam.key, 'briefing', { topic: 'site' });
  ok('before: nothing', before.body.result.decisions.length === 0 && before.body.result.items.length === 0 && before.body.result.open_work.length === 0 && before.body.result.deadlines.length === 0, before.body);
  const id = (await rest('recall', C, { q: 'site uses Preact' })).body.result.memories[0].id;

  ok('share', (await share(keys.DASHBOARD_KEY, 'site')).body.shared === true);
  const b = await as(sam.key, 'briefing', { topic: 'site' });
  ok('teammates see decisions, open work with notes, items and deadlines', b.body.result.decisions[0]?.by === 'owner' && b.body.result.open_work[0]?.note === 'half way' && b.body.result.open_work[0]?.agent === 'owner/claude' && b.body.result.items.some((i: any) => i.target === 'build:site:header' && i.state === 'done' && i.agent === 'owner/claude') && b.body.result.deadlines.length === 1, b.body);
  ok('the owner’s preference is a fact with a name, not one of sam’s preferences', !b.body.result.preferences.some((p: any) => p.fact.includes('commit')) && b.body.result.facts.some((p: any) => p.fact.includes('commit') && p.kind === 'preference' && p.by === 'owner') && b.body.summary.includes('{preference} (owner)'), b.body);
  const c = await as(sam.key, 'claim', { target: 'build:site:header' });
  ok('a duplicate now shows the receipt', c.body.result.already_done.receipt === 'pr-1' && c.body.result.already_done.private === undefined, c.body);
  const k = await as(sam.key, 'check', { target: 'build:site:header' });
  ok('check shows note and history', k.body.result.history.some((h: any) => h.note === 'shared header note' && h.user === 'owner' && h.agent === 'owner/claude'), k.body);
  ok('recall finds it by meaning or words', (await as(sam.key, 'recall', { q: 'Preact site' })).body.result.memories.some((m: any) => m.id === id && m.source_agent === 'owner/claude' && m.user === 'owner'));
  ok('only the author can change it', (await as(sam.key, 'forget', { id })).status === 403 && (await as(sam.key, 'remember', { fact: 'The site uses React.', topic: 'site', kind: 'decision', replaces_id: id })).status === 403);
  const snap = await asDash(sam.login, '/snapshot');
  ok('dashboard: shared events and facts are there', snap.body.actions.some((a: any) => a.target === 'build:site:header') && snap.body.memories.some((m: any) => m.id === id) && snap.body.claims.some((x: any) => x.target === 'build:site:footer'), snap.body.stats);
  ok('the private topic is still invisible', leaked().length === 0, leaked()[0]);

  await as(sam.key, 'log', { target: 'build:site:nav', status: 'done', topic: 'site', note: 'sams nav note' });
  ok('sharing is per person: sam’s work in the same topic stays private', !(await rest('briefing', C, { topic: 'site' })).body.summary.includes('build:site:nav'));
  await share(sam.login, 'site');
  const o = await rest('briefing', C, { topic: 'site' });
  ok('until sam shares it too', o.body.summary.split('\n').includes('done build:site:nav') && o.body.result.items.find((i: any) => i.target === 'build:site:nav').agent === 'sam/claude', o.body.summary);

  await rest('log', C, { target: 'build:site:old', status: 'found', topic: secret.topic, note: 'canary-moved' });
  await rest('log', C, { target: 'build:site:old', status: 'shortlisted', topic: 'site', note: 'now shared' });
  const moved = await as(sam.key, 'check', { target: 'build:site:old' });
  ok('an item moved into a shared topic doesn’t bring its private past along', moved.body.result.history.length === 1 && leaked().length === 0, moved.body);
  await rest('log', C, { target: 'build:site:header', status: 'found', topic: secret.topic });
  const out = await as(sam.key, 'check', { target: 'build:site:header' });
  ok('an item moved to a private topic takes its history with it (sam keeps their own events)', out.body.result.history.every((h: any) => h.user === 'sam') && out.body.result.private === true && !/shared header note|pr-1/.test(JSON.stringify(out.body)), out.body);

  heard.length = 0;
  ok('unshare', (await share(keys.DASHBOARD_KEY, 'site', false)).body.shared === false);
  const gone = [await as(sam.key, 'briefing', { topic: 'site' }), await as(sam.key, 'recall', { q: 'Preact site' }), await as(sam.key, 'recent', { limit: 100 }), await asDash(sam.login, '/snapshot'), await as(sam.key, 'check', { target: 'build:site:footer' })];
  ok('hidden again on the next read', !gone.some((r) => /Preact|half way|short commit|now shared/.test(JSON.stringify(r.body))), gone.map((r) => JSON.stringify(r.body).match(/Preact|half way|short commit|now shared/)?.[0]));
  ok('a topic must be a real slug', (await share(sam.login, 'Not%20A%20Slug')).status === 400 && (await dash(sam.login, '/team/topics/x', 'PUT', {})).status === 400);
}

section('Search: the index holds everyone’s facts, D1 decides who sees them');
{
  // 80 private facts closer to the question than sam's own would otherwise fill the results.
  await Promise.all(Array.from({ length: 80 }, (_, i) => rest('remember', C, { fact: `Canary garden hose number ${i} is green.`, topic: secret.topic, kind: 'fact' })));
  await as(sam.key, 'remember', { fact: 'The green garden hose is in the shed.', topic: 'garden', kind: 'fact' });
  heard.length = 0;
  const r = await as(sam.key, 'recall', { q: 'green garden hose number' });
  ok(`meaning search ran (${r.body.result.search_mode}) and returned only sam’s fact`, r.body.result.search_mode === 'hybrid' && r.body.result.memories.length === 1 && leaked().length === 0, r.body);
  const d = await asDash(sam.login, '/search?q=green%20garden%20hose%20number');
  const mine = new Set((await rest('recall', sam.key, { limit: 50, include_history: true })).body.result.memories.map((m: any) => m.id));
  ok('dashboard search too', d.body.hits.length === 1 && d.body.hits.every((h: any) => mine.has(h.id)), d.body);
  ok('the owner still finds theirs', (await rest('recall', C, { q: 'green garden hose number' })).body.result.memories.length > 10);
}

section('Dashboard: releasing and reopening');
{
  const path = (t: string, a: string) => `/target/${encodeURIComponent(t)}/${a}`;
  await rest('claim', C, { target: 'buy:shop:desk', topic: secret.topic });
  ok('a teammate can’t release the owner’s hold', (await asDash(sam.login, path('buy:shop:desk', 'release'), 'POST', {})).status === 409 && (await rest('check', C, { target: 'buy:shop:desk' })).body.result.state === 'claimed');
  ok('nor reopen what the owner finished', (await asDash(sam.login, path(secret.done, 'reopen'), 'POST', {})).status === 403 && (await rest('check', C, { target: secret.done })).body.result.state === 'done');
  await as(sam.key, 'log', { target: 'buy:shop:chair', status: 'done', topic: 'office', receipt: 'chair-1' });
  ok('but their own', (await asDash(sam.login, path('buy:shop:chair', 'reopen'), 'POST', {})).body.event.status === 'reopened');
  await as(sam.key, 'claim', { target: 'buy:shop:chair', topic: 'office' });
  const rel = await admin(path('buy:shop:chair', 'release'), 'POST', {});
  ok('the owner can release anyone’s hold', rel.body.event?.status === 'released' && (await as(kim.key, 'claim', { target: 'buy:shop:chair' })).body.result.outcome_unknown === true, rel.body);
  ok('…which doesn’t put it on the owner’s own list', !(await rest('briefing', C, {})).body.result.items.some((i: any) => i.target === 'buy:shop:chair'));
}

section('The owner has no special view into private work');
{
  await as(kim.key, 'log', { target: 'apply:bank:kims-job', status: 'found', topic: 'kims-search', note: 'kims-secret' });
  await as(kim.key, 'remember', { fact: 'kims-secret: Kim is changing jobs.', topic: 'kims-search', kind: 'fact' });
  const seen = [await admin('/snapshot'), await admin('/team'), await rest('briefing', C, {}), await rest('recent', C, { limit: 100 }), await rest('recall', C, { q: 'changing jobs' }), await admin('/search?q=changing%20jobs'), await admin('/target/apply%3Abank%3Akims-job')];
  ok('nothing of kim’s private topic', !seen.some((r) => /kims-secret|kims-search/.test(JSON.stringify(r.body))));
  ok('purge removes only the owner’s own data', (await admin('/purge', 'POST', { entity: 'bank', topic: 'kims-search' })).body.memories === 0 && (await rest('briefing', kim.key, { topic: 'kims-search' })).body.result.items.length === 1);
}

process.exit(summary());
