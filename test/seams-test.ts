// The extension points, proven with things added from test/ only (seams.ts).
import { admin, BASE, keys, mcp, ok, rest, section, summary } from '../scripts/lib.ts';
import { call, dash, person, share } from './people.ts';

const C = keys.HUB_KEY_CLAUDE;
const sam = await person('sam');
const calls = async () => (await call('/api/test/connector', null)).body as Array<{ hook: string; target: string; person: string; receipt: string | null; contact: string | null }>;
const callsFor = async (target: string) => (await calls()).filter((c) => c.target === target).map((c) => c.hook);
const events = async (filter: string) => (await admin(`/audit?limit=200&${filter}`)).body.entries as Array<Record<string, any>>;
/** Write-backs run after the response. */
const settled = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
const pause = () => new Promise((r) => setTimeout(r, 500));

section('A new tool appears everywhere');
{
  const r = await rest('ping_supplier', C, { supplier: 'acme', topic: 'buying', secret: 'do-not-keep' });
  ok('callable over REST', r.status === 200, r.body);
  ok('listed by /health, OpenAPI and MCP', (await call('/health', null)).body.tools.includes('ping_supplier') && !!(await call('/openapi.json', null)).body.paths['/api/v1/ping_supplier'] && (await mcp(`${BASE}/mcp/${C}`, 'tools/list')).body.result.tools.some((t: any) => t.name === 'ping_supplier'));
  const [e] = await events('status=sent');
  ok('in the audit with its label, description and receipt', e?.kind === 'supplier_ping' && e.label === 'Supplier ping' && e.subject === 'supplier:acme' && e.detail === 'asked acme' && e.receipt === 'ticket T-1', e);
  ok('only what the tool chose to keep', !JSON.stringify(e).includes('do-not-keep'));
  ok('in the dashboard feed', (await admin('/snapshot')).body.events.some((x: any) => x.kind === 'supplier_ping'));
  const week = (await admin('/summary')).body;
  ok('counted in the weekly summary', week.sections.find((s: any) => s.id === 'totals').rows.some((x: any) => x.label === 'Supplier ping: sent' && x.value === 1));
  ok('private like anything else', (await rest('ping_supplier', sam.key, { supplier: 'sams', topic: 'sams' })).status === 200 && !JSON.stringify(await events('status=sent')).includes('supplier:sams'));
}

section('A new export format and summary section are one entry each');
{
  const res = await fetch(`${BASE}/api/admin/audit/export?format=targets`, { headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}` } });
  ok('the format is offered', res.status === 200 && (await res.text()).includes('supplier:acme'));
  const week = (await admin('/summary')).body;
  ok('the section shows', week.sections.find((s: any) => s.id === 'suppliers')?.rows[0]?.label === 'supplier:acme');
}

section('A connector is off until the owner turns it on');
{
  const s = (await admin('/settings')).body;
  ok('listed, disabled', s.connectors.some((x: any) => x.name === 'demo') && s.connectors.every((x: any) => x.enabled === false), s.connectors);
  const c = await rest('claim', C, { target: 'email:crm-off:ann' });
  await rest('log', C, { target: 'email:crm-off:ann', status: 'done' });
  await pause();
  ok('nothing is called', c.body.result.connector_notes === undefined && (await calls()).length === 0);
  ok('members can’t turn it on', (await dash(sam.login, '/settings', 'PUT', { connectors: { demo: true } })).status === 403);
  ok('unknown connector → 400', (await admin('/settings', 'PUT', { connectors: { nope: true } })).status === 400);
  ok('the owner turns it on', (await admin('/settings', 'PUT', { connectors: { demo: true } })).body.connectors.find((x: any) => x.name === 'demo').enabled === true);
}

section('Lookup before claim, write-back after done');
{
  const t = 'email:crm-on:bea';
  const c = await rest('claim', C, { target: t, topic: 'sales' });
  ok('the agent is told what the outside system knows', c.body.result.claimed === true && c.body.result.connector_notes[0] === 'Demo CRM: already a customer' && c.body.summary.includes('already a customer'), c.body);
  await rest('log', C, { target: t, status: 'done', receipt: 'sent-1' });
  ok('written back once, with the receipt', await settled(async () => (await callsFor(t)).join() === 'lookup,writeBack') && (await calls()).find((x) => x.target === t && x.hook === 'writeBack')!.receipt === 'sent-1', await callsFor(t));
  ok('…and recorded', await settled(async () => (await events('status=written')).some((e) => e.subject === t && e.topic === 'sales' && e.detail === 'demo: crm-bea')));
  await rest('log', C, { target: t, status: 'done', receipt: 'sent-1' });
  await pause();
  ok('logging it again writes nothing', (await callsFor(t)).filter((h) => h === 'writeBack').length === 1);

  const race = 'email:crm-on:race';
  await Promise.all(Array.from({ length: 8 }, (_, i) => rest('log', C, { target: race, status: 'done', receipt: `r${i}` })));
  await pause();
  ok('8 at once: one write-back', (await callsFor(race)).filter((h) => h === 'writeBack').length === 1, await callsFor(race));

  await rest('log_many', C, { items: [{ target: 'email:crm-on:many-1', status: 'done' }, { target: 'email:crm-on:many-2', status: 'found' }, { target: 'write:acme:other', status: 'done' }] });
  ok('log_many: each new done that the connector handles', await settled(async () => (await callsFor('email:crm-on:many-1')).includes('writeBack')) && (await callsFor('email:crm-on:many-2')).length === 0 && (await callsFor('write:acme:other')).length === 0);
}

section('The connector is told the contact');
{
  const t = 'email:crm-on:mail';
  await rest('claim', C, { target: t, contact: ' Mail@Example.COM ' });
  await rest('log', C, { target: t, status: 'done', contact: 'mail@example.com' });
  await settled(async () => (await callsFor(t)).length === 2);
  ok('lowercased, on lookup and write-back', (await calls()).filter((c) => c.target === t).every((c) => c.contact === 'mail@example.com'), await calls());
  const later = 'email:crm-on:mail-later';
  await rest('claim', C, { target: later, contact: 'later@example.com' });
  await rest('log', C, { target: later, status: 'done' });
  await settled(async () => (await callsFor(later)).length === 2);
  ok('a done logged without it gets it from the claim', (await calls()).find((c) => c.target === later && c.hook === 'writeBack')?.contact === 'later@example.com', await calls());
}

section('50 dones in one call stay within D1’s 50 queries a request');
{
  const items = Array.from({ length: 50 }, (_, i) => ({ target: `email:crm-on:bulk-${i}`, status: 'done' }));
  const wrote = async () => (await calls()).filter((c) => c.hook === 'writeBack' && c.target.startsWith('email:crm-on:bulk-')).length;
  await call('/api/test/queries', null);
  const r = await rest('log_many', C, { items });
  ok('all written back', r.body.result?.logged === 50 && (await settled(async () => (await wrote()) === 50)), await wrote());
  await pause();
  const n = (await call('/api/test/queries', null)).body.queries as number;
  ok(`${n} queries`, n <= 20, n);
}

section('An outside failure never stops the work');
{
  const broken = await rest('claim', C, { target: 'email:crm-on:broken' });
  const done = await rest('log', C, { target: 'email:crm-on:broken', status: 'done' });
  ok('a failing system: claim and done still work', broken.body.result.claimed === true && !broken.body.result.connector_notes && done.body.result.logged === true);
  ok('…and both failures are recorded', await settled(async () => (await events('status=lookup_failed')).length === 1 && (await events('status=write_failed')).length === 1));
  await rest('claim', C, { target: 'email:crm-on:expired' });
  await settled(async () => (await events('status=lookup_failed')).length === 2);
  const failures = [...(await events('status=lookup_failed')), ...(await events('status=write_failed'))];
  ok('only a fixed code is stored, never what the system answered', failures.map((e) => e.payload.code).sort().join() === 'auth,error,error' && !/sk-leak|ann@|is down|401 body/.test(JSON.stringify(failures)), failures);
  const t0 = Date.now();
  const slow = await rest('claim', C, { target: 'email:crm-on:slow' });
  ok('a hanging system is given up on', slow.body.result.claimed === true && Date.now() - t0 < 10_000, Date.now() - t0);
}

section('A teammate’s private work never reaches the owner’s connector');
{
  await rest('claim', sam.key, { target: 'email:crm-sam:private', topic: 'sams-deals' });
  await rest('log', sam.key, { target: 'email:crm-sam:private', status: 'done' });
  await rest('claim', sam.key, { target: 'email:crm-sam:no-topic' });
  await rest('log', sam.key, { target: 'email:crm-sam:no-topic', status: 'done' });
  await pause();
  ok('not looked up, not written', (await calls()).every((c) => c.person !== 'sam'), (await calls()).filter((c) => c.person === 'sam'));
  await share(sam.login, 'sams-open');
  await rest('claim', sam.key, { target: 'email:crm-sam:shared', topic: 'sams-open' });
  await rest('log', sam.key, { target: 'email:crm-sam:shared', status: 'done' });
  ok('a shared topic does', await settled(async () => (await callsFor('email:crm-sam:shared')).join() === 'lookup,writeBack'), await callsFor('email:crm-sam:shared'));
  await rest('log', sam.key, { target: 'email:crm-sam:private', status: 'done' });
  await rest('claim', sam.key, { target: 'email:crm-sam:private', step: 'follow-up-1' });
  await pause();
  ok('a private item stays private, step or not', (await callsFor('email:crm-sam:private')).length === 0);
}

section('Turned off again');
{
  await admin('/settings', 'PUT', { connectors: { demo: false } });
  await rest('claim', C, { target: 'email:crm-later:cal' });
  await pause();
  ok('nothing is called', (await callsFor('email:crm-later:cal')).length === 0);
}

process.exit(summary());
