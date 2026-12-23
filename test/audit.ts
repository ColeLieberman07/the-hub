// The audit log and its export: filters, pages, who sees what, and that a spreadsheet
// can't be made to run anything. Private things contain the word "canary".
import { admin, BASE, keys, ok, rest, section, summary } from '../scripts/lib.ts';
import { csvCell } from '../src/core/export.ts';
import { addAgent, call, dash, person, share, sql } from './people.ts';

const C = keys.HUB_KEY_CLAUDE;
const sam = await person('sam');
const kim = await person('kim');

type Entry = Record<string, any>;
const q = (o: Record<string, string | number> = {}) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();
const audit = async (login: string, filter: Record<string, string | number> = {}) => (await dash(login, `/audit?${q({ limit: 200, ...filter })}`)).body as { entries: Entry[]; next_before: number | null };
const download = async (login: string, filter: Record<string, string | number> = {}) => {
  const res = await fetch(`${BASE}/api/admin/audit/export?${q(filter)}`, { headers: { authorization: `Bearer ${login}` } });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const OWNER = keys.DASHBOARD_KEY;
const subjects = (es: Entry[]) => es.map((e) => e.subject);

const FORMULAS = ['=HYPERLINK("https://x.test","open")', '+1+1', '-2+3', '@SUM(A1)', '\t=1', '  =1', '＝1'];

section('Work to look at');
{
  for (const [i, note] of FORMULAS.entries()) await rest('log', C, { target: `write:acme:formula-${i}`, status: 'done', topic: 'canary-owner', note });
  await rest('log', sam.key, { target: 'apply:acme:canary-private', status: 'done', topic: 'canary-sam', note: 'canary-sam-note', receipt: 'canary-sam-receipt' });
  await rest('remember', sam.key, { fact: 'The canary fact is private.', topic: 'canary-sam', kind: 'fact' });
  await rest('log', sam.key, { target: 'book:porter:shared-trip', status: 'done', topic: 'trips', note: 'shared, with "quotes",\nand a second line', receipt: 'PD-1' });
  await rest('remember', sam.key, { fact: 'Trips are booked refundable.', topic: 'trips', kind: 'preference' });
  await share(sam.login, 'trips');
  await rest('claim', C, { target: 'book:porter:shared-trip' });
}

section('Members see their own work and shared topics, nothing else');
{
  const own = (await audit(sam.login)).entries;
  ok('their own, private included', subjects(own).includes('apply:acme:canary-private') && own.every((e) => !e.redacted));
  const other = (await audit(kim.login)).entries;
  ok('a teammate: the shared topic only', subjects(other).includes('book:porter:shared-trip') && other.some((e) => e.kind === 'memory' && e.detail === 'Trips are booked refundable.'));
  ok('…nothing private, not even redacted', !/canary/i.test(JSON.stringify(other)) && other.every((e) => !e.redacted));
  ok('…not who else joined, or other people’s keys', !other.some((e) => (e.kind === 'team' || e.kind === 'agent') && e.person !== 'kim'), other.filter((e) => e.kind === 'team'));
  const recent = (await rest('recent', kim.key, { limit: 100 })).body.result.actions.map((a: any) => a.id).length;
  ok('the same item events the recent tool shows them', other.filter((e) => e.kind === 'item').length === recent, { audit: other.filter((e) => e.kind === 'item').length, recent });
}

section('The owner sees everything, a teammate’s private work only as who and when');
{
  const all = (await audit(OWNER)).entries;
  const hidden = all.filter((e) => e.redacted);
  ok('private events are there, redacted', hidden.length >= 3 && hidden.every((e) => e.person === 'sam' || e.person === 'kim'), hidden.length);
  ok('…with nothing but person and time', hidden.every((e) => e.kind === 'private' && e.subject === null && e.topic === null && e.outcome === '' && e.agent === '' && e.detail === null && e.receipt === null && Object.keys(e.payload).length === 0 && !!e.at), hidden[0]);
  ok('…and none of their words anywhere', !/canary-sam|canary-private|canary fact/i.test(JSON.stringify(all)));
  ok('the owner’s own work in full', all.some((e) => e.subject === 'write:acme:formula-0' && e.detail === FORMULAS[0]));
  ok('who joined the team, in full', all.some((e) => e.kind === 'team' && e.outcome === 'joined' && e.subject === 'sam'));
  for (const [name, filter] of Object.entries({ topic: { topic: 'canary-sam' }, agent: { agent: 'sam/claude' }, status: { status: 'done' } })) {
    const got = (await audit(OWNER, filter)).entries;
    ok(`filtering by ${name} never matches a redacted event`, got.every((e) => !e.redacted) && !/canary-sam|canary-private/.test(JSON.stringify(got)), got.filter((e) => e.redacted).length);
  }
  const sams = (await audit(OWNER, { person: 'sam' })).entries;
  ok('filtering by person does include them', sams.some((e) => e.redacted) && sams.every((e) => e.person === 'sam'));
}

section('Filters');
{
  const done = (await audit(OWNER, { status: 'done' })).entries;
  ok('status', done.length >= FORMULAS.length && done.every((e) => e.outcome === 'done'));
  const trips = (await audit(kim.login, { topic: 'trips', person: 'sam' })).entries;
  ok('topic and person together', trips.length >= 2 && trips.every((e) => e.topic === 'trips' && e.person === 'sam'));
  const agent = (await audit(kim.login, { agent: 'sam/claude' })).entries;
  ok('agent', agent.length > 0 && agent.every((e) => e.agent === 'sam/claude'));
  const today = new Date().toISOString().slice(0, 10);
  ok('a date covers its whole day', (await audit(OWNER, { from: today, to: today })).entries.length > 0);
  ok('before and after everything: empty', (await audit(OWNER, { to: '2000-01-01' })).entries.length === 0 && (await audit(OWNER, { from: '2999-01-01' })).entries.length === 0);
  const [at] = (await audit(OWNER)).entries.slice(-1).map((e) => e.at);
  ok('from is inclusive, to is exclusive', (await audit(OWNER, { from: at! })).entries.some((e) => e.at === at) && (await audit(OWNER, { to: at! })).entries.every((e) => e.at < at!));
  for (const bad of ['limit=0', 'limit=x', 'before=-1', 'from=yesterday']) ok(`${bad} → 400`, (await dash(OWNER, `/audit?${bad}`)).status === 400);
  ok('no key → 401', (await call('/api/admin/audit', null)).status === 401);
}

section('Pages');
{
  const before = (await audit(OWNER)).entries.map((e) => e.id);
  const walked: number[] = [];
  let cursor: number | null = null;
  let n = 0;
  do {
    const page = await audit(OWNER, { limit: 4, ...(cursor ? { before: cursor } : {}) });
    walked.push(...page.entries.map((e) => e.id));
    cursor = page.next_before;
    // New events keep arriving while we page back.
    await rest('log', C, { target: `write:acme:paging-${n++}`, status: 'found', topic: 'canary-owner' });
  } while (cursor);
  ok(`${walked.length} events in pages of 4: newest first, none twice, none missed`, walked.join() === before.join(), { walked: walked.length, before: before.length });
}

section('Export can’t run formulas');
{
  const csv = await download(OWNER);
  ok('a CSV download', csv.status === 200 && csv.headers.get('content-type')!.startsWith('text/csv') && csv.headers.get('content-disposition')!.includes('hub-audit.csv') && csv.text.startsWith('"id","time",'));
  const bytes = new Uint8Array(await (await fetch(`${BASE}/api/admin/audit/export`, { headers: { authorization: `Bearer ${OWNER}` } })).arrayBuffer());
  ok('…marked as UTF-8 for Excel', bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
  // The hub trims notes, so leading tabs and spaces are checked on the cell writer itself.
  for (const f of FORMULAS) ok(`${JSON.stringify(f)} is prefixed`, csv.text.includes(`"'${f.trim().replaceAll('"', '""')}"`) && csvCell(f) === `"'${f.replaceAll('"', '""')}"`);
  ok('line-break starts too', ['\n=1', '\r=1', '\nplain'].every((f) => csvCell(f).startsWith(`"'`)) && csvCell('a=1') === '"a=1"' && csvCell(null) === '""');
  const cells = [...csv.text.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]!.replaceAll('""', '"'));
  const risky = cells.filter((c) => /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/.test(c));
  ok('no cell starts like a formula', risky.length === 0, risky);
  ok('quotes and line breaks stay inside their cell', csv.text.includes('"shared, with ""quotes"",\nand a second line"'));
  const mine = await download(sam.login);
  const theirs = await download(kim.login);
  ok('the file follows the same privacy rules', mine.text.includes('canary-sam-note') && !/canary/i.test(theirs.text) && !/canary-sam|canary-private/.test(csv.text) && csv.text.includes('"private"'));
  const json = await download(kim.login, { format: 'json', topic: 'trips' });
  ok('JSON, filtered', JSON.parse(json.text).every((e: Entry) => e.topic === 'trips'));
  ok('unknown format → 400', (await download(OWNER, { format: 'xls' })).status === 400);
}

section('Sharing is read when asked, not when written');
{
  await share(sam.login, 'trips', false);
  const other = (await audit(kim.login)).entries;
  ok('unshared: gone for a teammate', !other.some((e) => e.topic === 'trips' && e.person === 'sam'));
  ok('…redacted for the owner', (await audit(OWNER, { person: 'sam' })).entries.filter((e) => e.redacted).length >= 4);
  await share(sam.login, 'trips');
  ok('shared again: back', (await audit(kim.login)).entries.some((e) => e.subject === 'book:porter:shared-trip' && e.person === 'sam'));
  await rest('log', sam.key, { target: 'book:porter:shared-trip', status: 'shortlisted', topic: 'canary-sam' });
  const moved = (await audit(kim.login)).entries;
  ok('item moved to a private topic: its older events are hidden too', !moved.some((e) => e.subject === 'book:porter:shared-trip' && e.person === 'sam'), moved.filter((e) => e.person === 'sam'));
}

section('The activity feed reads the same events');
{
  const snap = (await dash(kim.login, '/snapshot')).body;
  ok('nothing redacted, nothing private', snap.events.every((e: Entry) => !e.redacted) && !/canary/i.test(JSON.stringify(snap.events)));
  const mine = (await admin('/snapshot')).body.events as Entry[];
  ok('facts appear beside work items, administration doesn’t', mine.some((e) => e.kind === 'item') && (await dash(sam.login, '/snapshot')).body.events.some((e: Entry) => e.kind === 'memory') && !mine.some((e) => ['team', 'agent', 'data', 'settings'].includes(e.kind)));
}

section('Weekly summary');
{
  const summaryFor = async (login: string, week = '') => (await dash(login, `/summary${week && `?week=${week}`}`)).body;
  const of = (s: any, id: string) => s.sections.find((x: any) => x.id === id).rows as Array<{ label: string; value?: number; note?: string }>;
  const mine = await summaryFor(OWNER);
  ok('this week, Monday to Monday', new Date(mine.from).getUTCDay() === 1 && Date.parse(mine.to) - Date.parse(mine.from) === 7 * 86_400_000 && mine.events > 0, mine.from);
  ok('finished work with its receipts', of(await summaryFor(sam.login), 'done').some((r) => r.note === 'canary-sam-receipt'));
  ok('only what the viewer may read', !/canary-sam|canary-private/.test(JSON.stringify(mine)) && !/canary/i.test(JSON.stringify(await summaryFor(kim.login))));
  ok('blocked duplicates are listed', of(mine, 'duplicates').length > 0, of(mine, 'duplicates'));
  const toronto = await summaryFor(OWNER, '2027-03-10T12:00:00Z&offset=-300');
  ok('the viewer’s midnight', toronto.from === '2027-03-08T05:00:00.000Z' && (await dash(OWNER, '/summary?offset=9999')).status === 400, toronto.from);
  ok('another week is empty', (await summaryFor(OWNER, '2000-01-05')).events === 0);
  ok('members can’t change settings', (await dash(sam.login, '/settings', 'PUT', { summary: { week_start: 0 } })).status === 403);
  for (const summary of [{ week_start: 7 }, { utc_offset_minutes: 1.5 }, { sections: ['nope'] }]) ok(`${JSON.stringify(summary)} → 400`, (await admin('/settings', 'PUT', { summary })).status === 400);
  const saved = await admin('/settings', 'PUT', { summary: { week_start: 0, sections: ['done', 'totals'] } });
  const after = await summaryFor(OWNER);
  ok('the owner picks the week and the sections', saved.body.summary.week_start === 0 && new Date(after.from).getUTCDay() === 0 && after.sections.map((s: any) => s.id).join() === 'done,totals', after.from);
  ok('…and the change is logged', (await audit(OWNER)).entries.some((e) => e.kind === 'settings' && e.subject === 'summary'));
}

section('Administration is logged');
{
  await addAgent(OWNER, 'n8n-two');
  await admin('/agents/n8n-two/revoke', 'POST');
  const counted = async () => (await sql([`SELECT COUNT(*) AS n FROM actions WHERE target LIKE '%:acme:%' AND user_id = 'owner'`])).body.results[0][0].n as number;
  const had = await counted();
  const purged = (await admin('/purge', 'POST', { entity: 'acme', topic: 'canary-owner' })).body;
  ok('the purge count isn’t inflated by the event triggers', purged.actions === had && had > 0, { purged: purged.actions, had });
  const all = (await audit(OWNER)).entries;
  ok('agent keys', ['created', 'revoked'].every((o) => all.some((e) => e.kind === 'agent' && e.outcome === o && e.subject === 'n8n-two')));
  ok('a purge leaves a note of itself and none of the text', all.some((e) => e.kind === 'data' && e.outcome === 'purged') && !all.some((e) => e.person === 'owner' && String(e.subject).startsWith('write:acme:')), all.filter((e) => e.kind === 'data'));
  ok('…and the deleted rows’ events are gone', ((await sql([`SELECT COUNT(*) AS n FROM events WHERE subject LIKE 'write:acme:%'`])).body.results[0][0].n as number) === 0);
}

section('A long export says it was cut');
{
  await sql([`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10050)
    INSERT INTO events (kind, at, person, agent, subject, outcome) SELECT 'bulk', 1, 'owner', 'claude', 'bulk:' || i, 'ok' FROM n`]);
  const csv = await download(OWNER);
  ok('10,000 rows and where to continue', csv.text.trimEnd().split('\r\n').length === 10_001 && Number(csv.headers.get('x-hub-truncated-before')) > 0, csv.headers.get('x-hub-truncated-before'));
  ok('an unknown kind shows under its own name', (await audit(OWNER, { limit: 1 })).entries[0]!.label === 'bulk');
}

process.exit(summary());
