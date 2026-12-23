// The Salesforce connector against the in-memory Salesforce (fake-salesforce.ts).
import { admin, keys, ok, rest, section, summary } from '../scripts/lib.ts';
import { call, dash, person, share, sql } from './people.ts';

const C = keys.HUB_KEY_CLAUDE;
const SECRETS = /test-sf-secret-not-real|fake-access-token|secret-echo|test-client-id/;

const sf = async () => (await call('/api/test/sf', null)).body as any;
const setSf = (patch: object) => call('/api/test/sf', null, 'POST', patch);
const cron = () => call('/api/test/cron', null, 'POST');
const rows = async (q: string, ...params: unknown[]) => (await sql([q, ...params])).body.results[0] as any[];
const events = async (filter = '') => ((await admin(`/audit?limit=200&${filter}`)).body.entries as any[]).filter((e) => e.kind === 'connector');
const overview = async () => (await admin('/connectors/salesforce/overview')).body;
const act = (id: number, what: string, body?: unknown) => admin(`/connectors/salesforce/writes/${id}/${what}`, 'POST', body);
const put = (body: object) => admin('/connectors/salesforce/settings', 'PUT', body);
const pause = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const settled = async (check: () => Promise<boolean>, seconds = 8) => {
  for (let i = 0; i < seconds * 20; i++) {
    if (await check()) return true;
    await pause(50);
  }
  return false;
};
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
const contact = (id: string, email: string, more: object = {}) => ({ id, type: 'contact', email, name: `Name ${id}`, owner: 'Dana Rep', ...more });
const lead = (id: string, email: string, more: object = {}) => ({ id, type: 'lead', email, name: `Name ${id}`, owner: 'Lee Rep', status: 'Working', ...more });
const task = (who: string, ago: number, subject = 'Call') => ({ Id: `00T-${who}-${ago}`, WhoId: who, Subject: subject, Status: 'Completed', ActivityDate: day(ago) });
/** Claim for an address, as the owner's agent. */
const claim = async (n: string, email: string, more: object = {}, key = C) => (await rest('claim', key, { target: `email:globex:${n}`, contact: email, ...more })).body.result;
const done = (n: string, more: object = {}, key = C) => rest('log', key, { target: `email:globex:${n}`, status: 'done', receipt: `sent-${n}`, ...more });
const reset = async (more: object = {}) => {
  await setSf({ reset: true, ...more });
  await sql(['DELETE FROM connector_state']);
};
const writeFor = async (email: string) => (await overview()).writes.find((w: any) => w.contact === email);
const tasksFor = async (who: string) => (await sf()).tasks.filter((t: any) => t.WhoId === who && t.Subject.includes('[hub-ref:'));

const sam = await person('sam');

section('Off until the owner turns it on');
{
  await reset({ people: [contact('003a', 'first@globex.test')] });
  const c = await claim('off', 'first@globex.test');
  await done('off');
  await pause();
  const o = await overview();
  ok('set up, everything off, 14 days', o.configured === true && o.enabled === false && o.write === false && o.recent_days === 14 && o.writes.length === 0, o);
  ok('nothing is asked of Salesforce', c.claimed === true && !c.connector_notes && (await sf()).requests.length === 0 && (await sf()).tokens === 0);
  ok('teammates can’t see or switch it', (await dash(sam.login, '/connectors/salesforce/overview')).status === 403 && (await dash(sam.login, '/connectors/salesforce/settings', 'PUT', { enabled: true })).status === 403 && (await dash(sam.login, '/connectors/salesforce/test', 'POST')).status === 403);
  ok('bad settings → 400', (await put({ recent_days: 0 })).status === 400 && (await put({ write: 'yes' })).status === 400);
  const t = await admin('/connectors/salesforce/test', 'POST');
  ok('the connection test names the org type only', t.body.connected === true && t.body.org_type === 'Developer Edition' && !SECRETS.test(JSON.stringify(t.body)), t.body);
  ok('turned on, lookups only', (await put({ enabled: true })).body.enabled === true);
}

section('Lookup after a claim wins');
{
  await reset({ people: [contact('003a', 'ann@globex.test'), contact('003b', 'bob@globex.test'), lead('00Qc', "o'brien@globex.test")], tasks: [task('003a', 3), task('003b', 60)] });
  const a = await claim('ann', 'ann@globex.test');
  ok('recent activity warns, with owner; the claim succeeds', a.claimed === true && /Salesforce WARNING: recent activity with this person 3 days ago \(owner Dana Rep\)/.test(a.connector_notes[0]) && a.external_activity[0].days_ago >= 3, a);
  const b = await claim('bob', 'bob@globex.test');
  ok('old activity: no warning', /no activity in the last 14 days/.test(b.connector_notes[0]) && !/WARNING/.test(b.connector_notes[0]), b);
  const none = await claim('zed', 'zed@globex.test');
  ok('no match', /not in it/.test(none.connector_notes[0]) && !none.external_activity, none);
  const q = await claim('obrien', "o'brien@globex.test");
  ok('a quote in an address is escaped', /status Working/.test(q.connector_notes[0]) && (await sf()).requests.at(-1).soql.includes("o\\'brien"), q);
  const before = (await sf()).requests.length;
  const refused = await claim('ann', 'ann@globex.test', {}, keys.HUB_KEY_CHATGPT);
  await claim('no-contact', '');
  await rest('claim', C, { target: 'write:globex:letter', contact: 'ann@globex.test' });
  ok('a refused claim, no address, or no contacting: nothing asked', refused.claimed === false && !refused.connector_notes && (await sf()).requests.length === before);
  ok('one sign-in for all of it', (await sf()).tokens === 1, (await sf()).tokens);

  await share(sam.login, 'sams-open');
  const s = await claim('sam-ann', 'ann2@globex.test', { topic: 'sams-open' }, sam.key);
  ok('a teammate is told nothing when there is nothing recent', s.claimed === true && !s.connector_notes, s);
  await setSf({ people: [contact('003d', 'dee@globex.test', { status: 'x' })], tasks: [task('003d', 2)] });
  const s2 = await claim('sam-dee', 'dee@globex.test', { topic: 'sams-open' }, sam.key);
  ok('…and otherwise only that, and how long ago', /recent activity with this person 2 days ago/.test(s2.connector_notes[0]) && !/Dana|owner|status/.test(JSON.stringify([s2.connector_notes, s2.external_activity])) && Object.keys(s2.external_activity[0]).sort().join() === 'days_ago,source', s2);
}

section('Private work never reaches Salesforce');
{
  await reset({ people: [contact('003p', 'pia@globex.test')] });
  await put({ write: true });
  const c = await claim('sam-private', 'pia@globex.test', { topic: 'sams-secret' }, sam.key);
  await done('sam-private', {}, sam.key);
  await pause();
  ok('not looked up, and says so', c.claimed === true && c.connector_notes[0] === 'Salesforce not checked: private item.' && (await sf()).requests.length === 0, c);
  ok('not queued', (await rows(`SELECT * FROM connector_writes WHERE contact = 'pia@globex.test'`)).length === 0);

  await share(sam.login, 'sams-brief');
  await claim('sam-brief', 'pim@globex.test', { topic: 'sams-brief', step: 'two' }, sam.key);
  await done('sam-brief', { step: 'two', contact: 'pim@globex.test', topic: 'sams-brief' }, sam.key);
  await settled(async () => !!(await writeFor('pim@globex.test')));
  const w = await writeFor('pim@globex.test');
  await share(sam.login, 'sams-brief', false);
  const r = await act(w.id, 'approve');
  ok('unshared while waiting: cancelled, address dropped', r.status === 404 && (await rows(`SELECT status, contact FROM connector_writes WHERE id = ?1`, w.id))[0].status === 'cancelled' && !(await writeFor('pim@globex.test')), r.body);

  await share(sam.login, 'sams-brief');
  await done('sam-brief', { step: 'three', contact: 'pax@globex.test', topic: 'sams-brief' }, sam.key);
  await settled(async () => !!(await writeFor('pax@globex.test')));
  const w2 = await writeFor('pax@globex.test');
  // Approved, then unshared before the send.
  await sql([`UPDATE connector_writes SET status = 'queued' WHERE id = ?1`, w2.id]);
  await share(sam.login, 'sams-brief', false);
  await cron();
  ok('unshared before the send: nothing sent', (await rows(`SELECT status FROM connector_writes WHERE id = ?1`, w2.id))[0].status === 'cancelled' && (await sf()).tasks.length === 0);
}

section('Write-back waits for approval, once per contact');
{
  await reset({ people: [contact('003w', 'wes@globex.test')] });
  await put({ write: false });
  await claim('wes', 'wes@globex.test');
  await done('wes');
  await pause();
  ok('writes off: nothing queued', (await rows(`SELECT * FROM connector_writes WHERE contact = 'wes@globex.test'`)).length === 0);
  await put({ write: true });
  await done('no-receipt', { receipt: undefined, contact: 'nor@globex.test' });
  await done('wes', { step: 'two', contact: 'wes@globex.test', note: 'secret hub note' });
  await settled(async () => !!(await writeFor('wes@globex.test')));
  const w = await writeFor('wes@globex.test');
  ok('queued for approval, nothing sent; no receipt, no write', w.status === 'approval' && w.receipt === 'sent-wes' && (await tasksFor('003w')).length === 0 && !(await writeFor('nor@globex.test')), w);
  const [x, y] = await Promise.all([act(w.id, 'approve'), act(w.id, 'approve')]);
  await settled(async () => (await tasksFor('003w')).length === 1);
  await pause();
  const [t] = await tasksFor('003w');
  ok('approved twice at once: one Task', [x.status, y.status].every((s) => s === 200 || s === 409) && (await tasksFor('003w')).length === 1, [x.status, y.status]);
  ok('a completed Task with item, person, agent, date and receipt', t.Status === 'Completed' && t.Subject.startsWith('email:globex:wes [hub-ref:hw_') && /owner \(claude\)/.test(t.Description) && t.Description.includes('sent-wes') && t.ActivityDate === day(0), t);
  ok('the hub’s note is not sent', !JSON.stringify(t).includes('secret hub note'), t);
  await done('wes', { step: 'three', contact: 'wes@globex.test' });
  ok('the next one for them needs no approval', await settled(async () => (await tasksFor('003w')).length === 2), await tasksFor('003w'));
  const again = await claim('wes', 'wes@globex.test', { step: 'four' });
  ok('the hub’s own Tasks are not “recent activity”', !/WARNING/.test(again.connector_notes[0]), again);

  await admin('/connectors/salesforce/revoke', 'POST', { contact: 'wes@globex.test' });
  await done('wes', { step: 'five', contact: 'wes@globex.test' });
  ok('revoked: asks again', await settled(async () => (await writeFor('wes@globex.test'))?.status === 'approval') && (await tasksFor('003w')).length === 2);
  await act((await writeFor('wes@globex.test')).id, 'reject');
  await cron();
  ok('rejected: never sent', (await tasksFor('003w')).length === 2 && (await rows(`SELECT status FROM connector_writes WHERE contact = 'wes@globex.test' ORDER BY id DESC LIMIT 1`))[0].status === 'rejected');
}

/** Queue one write for a new address and approve it. */
async function approved(n: string): Promise<any> {
  const email = `${n}@globex.test`;
  await done(n, { contact: email });
  await settled(async () => !!(await writeFor(email)));
  const w = await writeFor(email);
  await act(w.id, 'approve');
  return w;
}
const row = async (id: number) => (await rows(`SELECT status, attempts, next_attempt_at, error_code, external_id FROM connector_writes WHERE id = ?1`, id))[0];
const becomes = (id: number, status: string, seconds?: number) => settled(async () => (await row(id)).status === status, seconds);

section('No match, and several');
{
  await reset();
  const w = await approved('nia');
  ok('no match: recorded, nothing created', (await becomes(w.id, 'no_match')) && (await sf()).tasks.length === 0);
  await setSf({ people: [contact('003n', 'nia@globex.test')] });
  await act(w.id, 'retry');
  ok('retried once they exist', await becomes(w.id, 'written'));

  await setSf({ people: [contact('003m1', 'max@globex.test'), contact('003m2', 'max@globex.test'), lead('00Qm', 'max@globex.test')] });
  const m = await approved('max');
  ok('several Contacts: the owner picks', await becomes(m.id, 'choose'));
  const list = (await admin(`/connectors/salesforce/writes/${m.id}/matches`)).body.records;
  ok('…from all matches', list.map((r: any) => r.id).sort().join() === '003m1,003m2,00Qm', list);
  ok('…not an unrelated record', (await act(m.id, 'pick', { record_id: '003n' })).status === 400);
  await act(m.id, 'pick', { record_id: '003m2' });
  ok('written to the picked one', (await becomes(m.id, 'written')) && (await tasksFor('003m2')).length === 1);
  await done('max', { step: 'two', contact: 'max@globex.test' });
  ok('…and remembered', await settled(async () => (await tasksFor('003m2')).length === 2) && (await tasksFor('003m1')).length === 0);

  await setSf({ people: [contact('003v', 'val@globex.test'), lead('00Qv', 'val@globex.test'), lead('00Qu', 'uma@globex.test', { converted: true })] });
  const v = await approved('val');
  ok('a Contact and a Lead: the Contact', (await becomes(v.id, 'written')) && (await tasksFor('003v')).length === 1);
  const u = await approved('uma');
  ok('a converted Lead is not a match', await becomes(u.id, 'no_match'));
}

section('Failures never stop the work');
{
  for (const [mode, code] of [['error', 'error'], ['busy', 'limit'], ['limit', 'limit'], ['refuse_login', 'auth'], ['other_org', 'auth'], ['bad_instance', 'auth'], ['hang', 'timeout']] as const) {
    await reset({ mode });
    const t0 = Date.now();
    const c = await claim(`fail-${mode}`.replace(/_/g, '-'), `f-${mode}@globex.test`);
    const [e] = await events('status=lookup_failed');
    ok(`${mode}: claimed, “not checked”, code ${code}`, c.claimed === true && c.connector_notes[0] === 'Salesforce not checked.' && e?.payload.code === code && Date.now() - t0 < 6000, { c, e, ms: Date.now() - t0 });
  }
  ok('the foreign address was never called', (await sf()).requests.length === 0);

  await reset({ mode: 'error' });
  for (const n of [1, 2, 3]) await claim(`br-${n}`, `br${n}@globex.test`);
  const asked = (await sf()).requests.length;
  const c = await claim('br-4', 'br4@globex.test');
  ok('after 3 failures it pauses; claims go on', c.claimed === true && c.connector_notes[0] === 'Salesforce not checked.' && (await sf()).requests.length === asked && !!(await overview()).paused_until, c);
  await setSf({ mode: 'ok' });
  await sql(['UPDATE connector_state SET open_until = 1']);
  ok('and resumes', /not in it/.test((await claim('br-5', 'br5@globex.test')).connector_notes[0]) && !(await overview()).paused_until);

  await setSf({ expireNext: true });
  const tokens = (await sf()).tokens;
  const x = await claim('expired', 'exp@globex.test');
  ok('an expired token: one new sign-in, then it works', /not in it/.test(x.connector_notes[0]) && (await sf()).tokens === tokens + 1, x);

  await setSf({ usage: { used: 12500, max: 15000 } });
  await claim('usage-1', 'u1@globex.test');
  const n = (await sf()).requests.length;
  const u = await claim('usage-2', 'u2@globex.test');
  ok('near the API allowance: lookups stop', u.claimed === true && u.connector_notes[0] === 'Salesforce not checked.' && (await sf()).requests.length === n, u);
}

section('Retries');
{
  await reset({ people: [contact('003r', 'rae@globex.test')] });
  const w = await approved('rae');
  await becomes(w.id, 'written');
  await setSf({ mode: 'error' });
  await done('rae', { step: 'two', contact: 'rae@globex.test' });
  const id = () => rows(`SELECT id FROM connector_writes WHERE contact = 'rae@globex.test' ORDER BY id DESC LIMIT 1`).then((r) => r[0].id as number);
  await settled(async () => (await row(await id())).error_code === 'error');
  const r = await id();
  const first = await row(r);
  ok('a failed send waits for later', first.status === 'queued' && first.attempts === 1 && first.next_attempt_at > Date.now(), first);
  await setSf({ mode: 'ok' });
  await sql(['DELETE FROM connector_state']);
  await cron();
  ok('not before it is due', (await row(r)).status === 'queued');
  await setSf({ mode: 'error' });
  for (let i = 0; i < 4; i++) {
    await sql([`UPDATE connector_writes SET next_attempt_at = 0 WHERE id = ?1`, r], ['DELETE FROM connector_state']);
    await cron();
  }
  ok('gives up after 5', (await row(r)).status === 'failed' && (await row(r)).attempts === 5, await row(r));
  await setSf({ mode: 'ok' });
  await sql(['DELETE FROM connector_state']);
  await act(r, 'retry');
  ok('the owner’s retry sends it', await becomes(r, 'written'));

  await setSf({ mode: 'hang_after_create' });
  const before = (await tasksFor('003r')).length;
  await done('rae', { step: 'three', contact: 'rae@globex.test' });
  await settled(async () => (await tasksFor('003r')).length === before + 1);
  const h = await id();
  await settled(async () => (await row(h)).error_code === 'timeout', 15);
  await setSf({ mode: 'ok' });
  await sql([`UPDATE connector_writes SET next_attempt_at = 0 WHERE id = ?1`, h], ['DELETE FROM connector_state']);
  await cron();
  ok('a Task made but never confirmed is found, not made again', (await row(h)).status === 'written' && (await tasksFor('003r')).length === before + 1, { row: await row(h), n: (await tasksFor('003r')).length, before });

  await put({ write: false });
  await sql([
    `INSERT INTO connector_writes (connector, ref, target, contact, person, agent, receipt, done_at, status, updated_at)
     SELECT 'salesforce', 'hw_two' || value, 'email:globex:two' || value, 'rae@globex.test', 'owner', 'claude', 'r', 1, 'queued', 1 FROM json_each('[1,2,3,4]')`,
  ]);
  const n = (await tasksFor('003r')).length;
  await cron();
  ok('writes switched off: the queue waits', (await tasksFor('003r')).length === n);
  await put({ write: true });
  await Promise.all([cron(), cron(), cron()]);
  ok('three runs at once: each written once', (await tasksFor('003r')).length === n + 4, (await tasksFor('003r')).length - n);
}

section('D1 limits');
{
  await reset({ people: Array.from({ length: 50 }, (_, i) => contact(`003k${i}`, `bulk${i}@globex.test`)) });
  // Already approved, so the request itself sends some too.
  await sql([`INSERT INTO connector_contacts (connector, contact, approved_at, updated_at) SELECT 'salesforce', 'bulk' || value || '@globex.test', 1, 1 FROM json_each(?1)`, JSON.stringify(Array.from({ length: 50 }, (_, i) => i))]);
  await call('/api/test/queries', null);
  const r = await rest('log_many', C, { items: Array.from({ length: 50 }, (_, i) => ({ target: `email:globex:bulk-${i}`, status: 'done', receipt: `b${i}`, contact: `bulk${i}@globex.test` })) });
  await settled(async () => (await sf()).tasks.length === 3);
  await pause(1000);
  const q = (await call('/api/test/queries', null)).body.queries as number;
  const queued = (await rows(`SELECT COUNT(*) AS n FROM connector_writes WHERE contact LIKE 'bulk%'`))[0].n;
  ok(`50 new dones: all queued, 3 sent at once, ${q} queries`, r.body.result?.logged === 50 && queued === 50 && (await sf()).tasks.length === 3 && q >= 10 && q <= 40, { q, queued, tasks: (await sf()).tasks.length });
}

section('What the dashboard loads');
{
  ok('the owner sees the connector listed', (await admin('/connectors')).body.connectors.map((c: any) => c.name).join() === 'salesforce');
  ok('teammates don’t', (await dash(sam.login, '/connectors')).status === 403);
  const s = (await admin('/settings')).body.connectors;
  ok('it has its own panel, not a summary option', s.length === 1 && s[0].own_panel === true, s);
}

section('Audit, export and purge');
{
  const all = await events();
  const exported = await (await fetch(`${process.env.HUB_URL}/api/admin/audit/export?format=json`, { headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}` } })).text();
  const connector = JSON.stringify(JSON.parse(exported).filter((e: any) => e.kind === 'connector'));
  const outcomes = new Set(all.map((e) => e.outcome));
  ok('lookups and writes are recorded', ['lookup_failed', 'write_queued', 'write_approved', 'written', 'write_failed'].every((o) => outcomes.has(o)), [...outcomes]);
  ok('no address, name, token or secret in them', !/@|Name 0|Dana|Lee Rep/.test(connector) && !SECRETS.test(exported), connector.slice(0, 300));
  ok('the payload is connector, record and code only', all.every((e) => Object.keys(e.payload).every((k) => ['connector', 'record', 'code'].includes(k))), all.find((e) => Object.keys(e.payload).some((k) => !['connector', 'record', 'code'].includes(k))));
  ok('no secret in any dashboard answer', !SECRETS.test(JSON.stringify(await overview()) + JSON.stringify((await admin('/snapshot')).body)));
  const p = await admin('/purge', 'POST', { entity: 'globex' });
  ok('purge removes the owner’s writes and contacts', p.status === 200 && (await rows(`SELECT * FROM connector_writes WHERE person = 'owner'`)).length === 0 && (await rows(`SELECT contact FROM connector_contacts WHERE contact = 'wes@globex.test'`)).length === 0, p.body);
}

process.exit(summary());
