// End-to-end check of every endpoint against a live deployment.
//   node scripts/verify.ts [base-url]
// Uses throwaway targets/topics under "verify-<run>" so it never touches real data.
import { admin, BASE, keys, mcp, ok, rest, section, summary } from './lib.ts';

const run = Date.now().toString(36);
const T = (item: string) => `apply:verify-${run}:${item}`;
const topic = `verify-${run}`;
const C = keys.HUB_KEY_CLAUDE;
const N = keys.HUB_KEY_N8N;
const G = keys.HUB_KEY_CHATGPT;

console.log(`Verifying ${BASE} (run ${run})`);

section('Public endpoints');
{
  const h = await fetch(`${BASE}/health`).then((r) => r.json());
  ok('GET /health → ok with 9 tools', h.ok === true && h.tools.length === 9, h);
  const o = await fetch(`${BASE}/openapi.json`).then((r) => r.json());
  ok('GET /openapi.json → OpenAPI 3.1 with 9 tool paths', o.openapi === '3.1.0' && Object.keys(o.paths).length === 9, Object.keys(o.paths ?? {}));
  ok('openapi: read tools expose GET, write tools POST only', !!o.paths['/api/v1/briefing'].get && !o.paths['/api/v1/claim'].get);
  ok('openapi: x-hub-key security scheme', o.components.securitySchemes.HubKey.name === 'x-hub-key');
  const dash = await fetch(`${BASE}/`);
  ok('GET / → dashboard HTML', dash.status === 200 && (await dash.text()).includes('<div id="app">'));
}

section('Auth');
{
  const none = await rest('briefing', null, {});
  ok('no key → 401 unauthorized with hint', none.status === 401 && none.body.error.code === 'unauthorized' && !!none.body.error.hint, none);
  const bad = await rest('briefing', 'x'.repeat(40), {});
  ok('wrong key → 401', bad.status === 401, bad);
  const bearer = await fetch(`${BASE}/api/v1/recent`, { headers: { authorization: `Bearer ${C}` } });
  ok('Authorization: Bearer also accepted', bearer.status === 200);
  const adm = await fetch(`${BASE}/api/admin/pulse`, { headers: { authorization: `Bearer ${C}` } });
  ok('agent key cannot use the dashboard API → 401', adm.status === 401);
}

section('Dashboard: who is signed in');
{
  const p = await admin('/pulse');
  ok('pulse says it is the owner, and whether team mode is set up', p.body.me === 'owner' && p.body.owner === true && typeof p.body.team === 'boolean' && Array.isArray(p.body.people), p.body);
}

section('remember / recall / forget');
let firstId = '';
{
  const r = await rest('remember', C, { fact: `Verify run ${run}: prefers backend internships in Toronto.`, topic, kind: 'preference' });
  firstId = r.body?.result?.memory?.id;
  ok('remember → stored, id m_…', r.status === 200 && r.body.result.stored === true && /^m_/.test(firstId), r.body);
  ok('remember: source_agent comes from the key (claude)', r.body.result.memory.source_agent === 'claude');

  const exact = await rest('remember', N, { fact: `Verify run ${run}: prefers backend internships in Toronto.`, topic, kind: 'preference' });
  ok('exact duplicate → not stored, duplicate_of', exact.body.result.stored === false && exact.body.result.duplicate_of === firstId, exact.body);

  const near = await rest('remember', N, { fact: `Verify run ${run}: prefers backend internships located in Toronto.`, topic, kind: 'preference' });
  ok('near-duplicate → stored with near_duplicate warning', near.body.result.stored === true && near.body.result.warnings.some((w: any) => w.code === 'near_duplicate'), near.body.result?.warnings);
  const nearId = near.body.result.memory.id;

  const pw = await rest('remember', C, { fact: 'My Workday password is Hunter2!2026', topic, kind: 'fact' });
  ok('password → 422 sensitive_content (value not echoed)', pw.status === 422 && pw.body.error.code === 'sensitive_content' && !JSON.stringify(pw.body).includes('Hunter2'), pw.body);
  const card = await rest('remember', C, { fact: 'Pay the deposit with card 4111 1111 1111 1111.', topic, kind: 'fact' });
  ok('card number → 422 sensitive_content', card.status === 422 && card.body.error.details.detected === 'card_number', card.body);
  const sin = await rest('remember', C, { fact: 'My SIN is 046 454 286.', topic, kind: 'fact' });
  ok('government ID (SIN) → 422 sensitive_content', sin.status === 422 && sin.body.error.details.detected === 'government_id', sin.body);
  const safe = await rest('remember', C, { fact: `Verify run ${run}: the Workday password is kept in the password manager.`, topic, kind: 'fact' });
  ok('pointer to a password (no secret) is allowed', safe.status === 200 && safe.body.result.stored, safe.body);

  const bogus = await rest('remember', C, { fact: 'x is y.', topic, kind: 'bogus' });
  ok('bad kind → 400 validation_error naming the field, with example', bogus.status === 400 && bogus.body.error.field === 'kind' && !!bogus.body.error.example, bogus.body);

  const rep = await rest('remember', C, { fact: `Verify run ${run}: prefers backend or infra internships in Toronto or remote.`, topic, kind: 'preference', replaces_id: firstId });
  ok('replaces_id → new fact stored, old one replaced', rep.body.result.stored && rep.body.result.replaced?.id === firstId, rep.body);
  const repId = rep.body.result.memory.id;
  const again = await rest('remember', C, { fact: `Verify run ${run}: something else.`, topic, kind: 'fact', replaces_id: firstId });
  ok('replacing an inactive fact → 409 conflict pointing at current version', again.status === 409 && again.body.error.details.current_id === repId, again.body);

  const byTopic = await rest('recall', G, { topic });
  ok('recall(topic) → only active facts', byTopic.body.result.memories.every((m: any) => m.active) && !byTopic.body.result.memories.some((m: any) => m.id === firstId), byTopic.body);
  const hist = await rest('recall', G, { topic, include_history: true });
  ok('recall(include_history) → includes replaced fact', hist.body.result.memories.some((m: any) => m.id === firstId && m.replaced_by === repId), hist.body);
  const q = await rest('recall', G, { q: 'Workday password manager' });
  ok('recall(q) → keyword/meaning search finds the fact', q.body.result.memories.some((m: any) => m.fact.includes('password manager')), q.body.result);
  const get = await fetch(`${BASE}/api/v1/recall?topic=${topic}&limit=2`, { headers: { 'x-hub-key': G } }).then((r) => r.json());
  ok('GET /api/v1/recall?topic=&limit=2 (query coercion)', get.ok && get.result.memories.length <= 2, get);
  const none = await rest('recall', G, { q: 'zzqx unrelated nonsense' });
  ok('recall with no match lists existing topics', none.body.result.memories.length === 0 && Array.isArray(none.body.result.topics), none.body.result);

  const f = await rest('forget', C, { id: nearId });
  ok('forget → forgotten', f.body.result.forgotten === true, f.body);
  const f2 = await rest('forget', C, { id: nearId });
  ok('forget again → idempotent, unchanged', f2.status === 200 && f2.body.result.forgotten === false, f2.body);
  const f3 = await rest('forget', C, { id: 'm_doesnotexist' });
  ok('forget unknown id → 404 not_found', f3.status === 404, f3.body);
}

section('check / claim / log');
{
  const badT = await rest('check', C, { target: 'Apply Shopify Backend Intern' });
  ok('invalid target → 400 invalid_target showing the format', badT.status === 400 && badT.body.error.code === 'invalid_target' && badT.body.error.hint.includes('verb:entity:item'), badT.body);
  const sug = await rest('check', C, { target: 'Apply:Shopify:Backend Intern' });
  ok('invalid target → suggests a corrected target', sug.body.error.example === 'apply:shopify:backend-intern', sug.body.error);

  const free = await rest('check', G, { target: T('a') });
  ok('check new target → free, can_claim', free.body.result.state === 'free' && free.body.result.can_claim === true, free.body);

  const c1 = await rest('claim', C, { target: T('a'), note: 'verify', ttl_minutes: 10 });
  ok('claim (claude) → claimed with expiry', c1.body.result.claimed === true && !!c1.body.result.expires_at, c1.body);
  const c2 = await rest('claim', C, { target: T('a') });
  ok('claim again by holder → renewed', c2.body.result.claimed === true && c2.body.result.renewed === true, c2.body);
  const c3 = await rest('claim', N, { target: T('a') });
  ok('claim by n8n while held → refused, reason held, held_by claude', c3.body.result.claimed === false && c3.body.result.reason === 'held' && c3.body.result.held_by === 'claude', c3.body);

  const held = await rest('check', N, { target: T('a') });
  ok('check while held → claimed, can_claim false for n8n', held.body.result.state === 'claimed' && held.body.result.can_claim === false, held.body.result);

  const lOther = await rest('log', N, { target: T('a'), status: 'done' });
  ok('log done by non-holder → 409 claim_held', lOther.status === 409 && lOther.body.error.code === 'claim_held', lOther.body);
  const relOther = await rest('log', N, { target: T('a'), status: 'released' });
  ok('release by non-holder → 409 not_holder', relOther.status === 409 && relOther.body.error.code === 'not_holder', relOther.body);

  const done = await rest('log', C, { target: T('a'), status: 'done', note: 'Submitted, confirmation #V1' });
  ok('log done by holder → logged, no auto-claim', done.body.result.logged && done.body.result.auto_claimed === false, done.body);
  const afterDone = await rest('claim', N, { target: T('a') });
  ok('claim after done → refused, reason done', afterDone.body.result.claimed === false && afterDone.body.result.reason === 'done', afterDone.body);
  const dupDone = await rest('log', N, { target: T('a'), status: 'done' });
  ok('log done on an already-done target → "already found by claude …"', dupDone.status === 200 && dupDone.body.result.already_found?.by === 'claude' && dupDone.body.summary.startsWith('ALREADY FOUND by claude'), dupDone.body);

  const direct = await rest('log', N, { target: T('b'), status: 'failed', note: 'portal 500' });
  ok('log failed on a free target → auto-claimed in the same write', direct.body.result.auto_claimed === true, direct.body);
  const hb = await rest('check', N, { target: T('b') });
  ok('…history shows claimed then failed', hb.body.result.history.map((h: any) => h.status).join(',') === 'failed,claimed', hb.body.result.history);
  const retry = await rest('claim', C, { target: T('b') });
  ok('failed target can be claimed again', retry.body.result.claimed === true, retry.body);
  const rel = await rest('log', C, { target: T('b'), status: 'released', note: 'giving up for now' });
  ok('release by holder → logged', rel.body.result.logged === true, rel.body);
  const relNone = await rest('log', C, { target: T('b'), status: 'released' });
  ok('release with no live claim → 409 not_holder', relNone.status === 409, relNone.body);

  const badStatus = await rest('log', C, { target: T('b'), status: 'claimed' });
  ok('log status=claimed → 400 validation_error (use claim)', badStatus.status === 400 && badStatus.body.error.field === 'status', badStatus.body);

  const ttl = await rest('claim', C, { target: T('c'), ttl_minutes: 1 });
  ok('ttl below minimum → 400 validation_error', ttl.status === 400 && ttl.body.error.field === 'ttl_minutes', ttl.body);
}

section('Company aliases + posting URLs');
{
  const org = `verify-${run}`;
  const alias = `verify-${run}-alias`;
  const put = await fetch(`${BASE}/api/admin/aliases`, { method: 'PUT', headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ alias, canonical: org }) }).then((r) => r.json());
  ok('admin: add alias', put.ok, put);
  const viaAlias = await rest('log', G, { target: `research:${alias}:alias-test`, status: 'done', note: 'via alias' });
  ok('log under alias → stored under canonical org', viaAlias.body.result?.target === `research:${org}:alias-test` && viaAlias.body.result.resolution?.entity_alias?.to === org, viaAlias.body);
  const chk = await rest('check', C, { target: `research:${alias}:alias-test` });
  ok('check under alias → sees the canonical target as done', chk.body.result.target === `research:${org}:alias-test` && chk.body.result.state === 'done', chk.body.result);
  const suffix = await rest('check', C, { target: `research:${org}-inc:alias-test` });
  ok('legal suffix (-inc) stripped', suffix.body.result.target === `research:${org}:alias-test`, suffix.body.result);
  const aliases = await admin('/aliases');
  ok('admin: list aliases includes seeded coke-canada → coca-cola', aliases.body.aliases.some((a: any) => a.alias === 'coke-canada' && a.canonical === 'coca-cola'), aliases.body);
  const del = await fetch(`${BASE}/api/admin/aliases/${alias}`, { method: 'DELETE', headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}` } }).then((r) => r.json());
  ok('admin: delete alias', del.ok, del);

  const url = `https://jobs.example.com/postings/${run}/data-intern`;
  const first = await rest('log', G, { target: `research:${org}:url-a`, status: 'done', note: 'first find', url });
  ok('log with url → stored', first.body.result?.logged === true, first.body);
  const second = await rest('log', C, { target: `research:${org}:totally-different-name`, status: 'done', note: `same posting ${url}/?utm_source=x#apply` });
  ok('same posting (URL in note, tracking params) under another name → matched + "already found by chatgpt"', second.body.result?.target === `research:${org}:url-a` && second.body.result.already_found?.by === 'chatgpt' && second.body.result.resolution?.matched_url, second.body);
  const chkUrl = await rest('check', N, { target: `research:${org}:yet-another`, url: `${url}?utm_campaign=y` });
  const prod = await rest('log', G, { target: `buy:${org}:headphones`, status: 'found', topic, url: 'https://www.amazon.ca/Sony-WH1000XM6/dp/B0F1234567/ref=sr_1_1?keywords=sony&tag=abc' });
  const prod2 = await rest('check', C, { target: `buy:${org}:sony-xm6`, url: 'https://amazon.ca/gp/product/B0F1234567' });
  ok('any link: product URLs collapse to their id', prod.body.ok && prod2.body.result.target === `buy:${org}:headphones` && prod2.body.result.state === 'found', prod2.body.result);
  await rest('log', G, { target: `research:${org}:paper`, status: 'found', topic, url: 'https://arxiv.org/pdf/2403.01234v2' });
  const paper = await rest('check', C, { target: `research:${org}:other-name`, url: 'https://arxiv.org/abs/2403.01234' });
  ok('any link: paper abs/pdf URLs match', paper.body.result.target === `research:${org}:paper`, paper.body.result);
  ok('check with url → resolves to the existing item', chkUrl.body.result.target === `research:${org}:url-a` && chkUrl.body.result.state === 'done', chkUrl.body.result);
  const other = await rest('check', N, { target: `apply:${org}:yet-another`, url });
  ok('url match is per verb (apply ≠ research)', other.body.result.target === `apply:${org}:yet-another` && other.body.result.state === 'free', other.body.result);
  const li1 = await rest('log', G, { target: `research:${org}:li`, status: 'done', url: 'https://ca.linkedin.com/jobs/view/software-intern-at-example-co-4312345678?trk=public' });
  const li2 = await rest('check', C, { target: `research:${org}:li-other`, url: 'https://www.linkedin.com/jobs/view/4312345678/' });
  ok('LinkedIn URLs normalize to job id', li1.body.ok && li2.body.result.target === `research:${org}:li`, li2.body.result);
  const badUrl = await rest('log', G, { target: `research:${org}:x`, status: 'done', url: 'not a url' });
  ok('invalid url → 400 validation_error on url', badUrl.status === 400 && badUrl.body.error.field === 'url', badUrl.body);
}

section('Lifecycle stages + topics');
{
  const org = `verify-${run}`;
  const S = (n: string) => `book:${org}:${n}`;
  const f = await rest('log', G, { target: S('flight-1'), status: 'found', note: 'AC 755 C$412', topic });
  ok('log found → state found, no auto-claim event', f.body.result?.state === 'found' && f.body.result.auto_claimed === false, f.body);
  const dupFound = await rest('log', C, { target: S('flight-1'), status: 'found', topic });
  ok('log found on a found item → "already found by chatgpt"', dupFound.body.result?.already_found?.by === 'chatgpt' && dupFound.body.summary.startsWith('ALREADY FOUND by chatgpt'), dupFound.body);
  const chkF = await rest('check', N, { target: S('flight-1') });
  ok('check found item → FOUND, topic kept, claimable', chkF.body.result.state === 'found' && chkF.body.result.topic === topic && chkF.body.result.can_claim === true, chkF.body.result);
  const sl = await rest('log', C, { target: S('flight-1'), status: 'shortlisted', note: 'keep for Friday' });
  ok('found → shortlisted (progression, no warning)', sl.body.result?.state === 'shortlisted' && !sl.body.result.already_found, sl.body);
  const ip = await rest('log', C, { target: S('flight-1'), status: 'in_progress', ttl_minutes: 60 });
  ok('in_progress → hold with expiry', ip.body.result?.state === 'in_progress' && !!ip.body.result.expires_at, ip.body);
  const blocked = await rest('claim', N, { target: S('flight-1') });
  ok('claim on another agent’s in_progress → REFUSED', blocked.body.result?.claimed === false, blocked.body);
  const blockedLog = await rest('log', G, { target: S('flight-1'), status: 'dismissed' });
  ok('log on another agent’s in_progress → 409 claim_held', blockedLog.status === 409 && blockedLog.body.error.code === 'claim_held', blockedLog.body);
  const done = await rest('log', C, { target: S('flight-1'), status: 'done', note: 'booked, conf #XYZ' });
  ok('holder logs done', done.body.result?.state === 'done', done.body);
  const afterDone = await rest('log', G, { target: S('flight-1'), status: 'shortlisted' });
  ok('shortlisted on a done item → recorded, item stays DONE, warning', afterDone.body.result?.state === 'done' && afterDone.body.result.already_found?.stage === 'done', afterDone.body);
  const ipDone = await rest('log', G, { target: S('flight-1'), status: 'in_progress' });
  ok('in_progress on a done item → 409 conflict', ipDone.status === 409 && ipDone.body.error.code === 'conflict', ipDone.body);
  const dis = await rest('log', G, { target: S('hotel-1'), status: 'dismissed', note: 'too far from venue', topic });
  ok('log dismissed', dis.body.result?.state === 'dismissed', dis.body);
  const disFound = await rest('log', C, { target: S('hotel-1'), status: 'found' });
  ok('found on a dismissed item → "already dismissed", stays dismissed', disFound.body.result?.state === 'dismissed' && disFound.body.result?.already_found?.stage === 'dismissed' && disFound.body.summary.startsWith('ALREADY DISMISSED'), disFound.body);
  const rt = await rest('recent', N, { topic, limit: 50 });
  ok('recent(topic) → only that topic', rt.body.result.actions.length > 0 && rt.body.result.actions.every((a: any) => a.topic === topic), rt.body.result);
  const bt = await rest('briefing', N, { topic });
  const txt: string = bt.body.summary;
  ok('briefing(topic) lists each known item on one line', txt.split('\n').includes(`dismissed ${S('hotel-1')}`) && txt.split('\n').includes(`done ${S('flight-1')}`), txt.slice(0, 1500));
  ok('briefing items carry stage + topic', bt.body.result.items.some((i: any) => i.target === S('hotel-1') && i.state === 'dismissed' && i.topic === topic), bt.body.result.items?.slice(0, 3));
  const other = await rest('briefing', N, { topic: 'job-search' });
  ok('focused briefing lists other topics as counts only', other.body.summary.includes('OTHER TOPICS: ') && other.body.summary.includes(`${topic} `) && !other.body.summary.includes(S('hotel-1')), other.body.summary.slice(-400));

  // log_many: one call, same rules as log, one transaction
  await rest('claim', N, { target: S('held-1'), topic });
  const many = await rest('log_many', G, {
    topic,
    items: [
      { target: S('car-1'), status: 'found', note: 'Compact, C$40/day', url: `https://example.com/cars/${run}/1?utm_source=x` },
      { target: S('car-2'), status: 'shortlisted' },
      { target: S('hotel-1'), status: 'found' },
      { target: S('held-1'), status: 'found' },
      { target: S('car-1-renamed'), status: 'found', url: `https://example.com/cars/${run}/1` },
    ],
  });
  const mi = many.body.result?.items ?? [];
  ok('log_many → 4/5 logged in one call', many.status === 200 && many.body.result.logged === 4 && mi.length === 5, many.body);
  ok('log_many applies log rules per item (stays dismissed, held → REFUSED claim_held)', mi[2]?.state === 'dismissed' && mi[2]?.already_found?.stage === 'dismissed' && mi[3]?.ok === false && mi[3]?.error?.code === 'claim_held', mi);
  ok('log_many matches links within the same call (renamed item → ALREADY FOUND)', mi[4]?.target === S('car-1') && mi[4]?.already_found?.stage === 'found', mi[4]);
  ok('log_many text: one line per item', many.body.summary.split('\n').length === 6 && many.body.summary.includes(`REFUSED ${S('held-1')}`) && many.body.summary.includes(`SHORTLISTED ${S('car-2')}`), many.body.summary);
  const bad = await rest('log_many', G, { items: [{ target: S('ok-1'), status: 'found' }, { target: 'not a target', status: 'found' }] });
  ok('log_many with one invalid target → 400, nothing logged', bad.status === 400 && (await rest('check', G, { target: S('ok-1') })).body.result.state === 'free', bad.body);
}

section('Project work');
{
  const P = (n: string) => `build:verify-${run}:${n}`;
  const dec = await rest('remember', C, { fact: `verify-${run} project uses one D1 batch per briefing.`, topic, kind: 'decision' });
  ok('remember a project decision', dec.body.result?.stored === true, dec.body);
  const ip = await rest('log', C, { target: P('log-many'), status: 'in_progress', topic, note: 'tests left to write' });
  ok('log project work item in_progress', ip.body.result?.state === 'in_progress', ip.body);
  const pb = await rest('briefing', G, { topic });
  const pl: string[] = pb.body.summary.split('\n');
  ok('briefing(project) opens with decisions', pl[1] === `DECISIONS ${topic}:` && pl.slice(2, 8).some((l) => l.includes('one D1 batch per briefing')), pl.slice(0, 8));
  ok('briefing(project) shows open work with note, before preferences', pb.body.result.open_work.some((w: any) => w.target === P('log-many') && w.note === 'tests left to write') && pl.findIndex((l) => l.startsWith('- in_progress ' + P('log-many'))) < pl.findIndex((l) => l.startsWith('PREFS')), pl.slice(0, 12));
  ok('open work is not repeated under KNOWN', !pl.includes(`in_progress ${P('log-many')}`) && !pb.body.result.items.some((i: any) => i.target === P('log-many')), pb.body.result.items);
  const fin = await rest('log_many', C, { topic, items: [{ target: P('log-many'), status: 'done', note: 'shipped' }, { target: P('timing'), status: 'in_progress', note: 'dashboard view left' }] });
  ok('log_many finishes one work item and opens another', fin.body.result?.logged === 2 && fin.body.result.items[0].state === 'done', fin.body);
  const pb2 = await rest('briefing', G, { topic });
  ok('briefing(project) after: done item under KNOWN, new one under OPEN WORK', pb2.body.summary.split('\n').includes(`done ${P('log-many')}`) && pb2.body.result.open_work.some((w: any) => w.target === P('timing')), pb2.body.summary.slice(0, 800));
}

section('recent / briefing');
{
  const r = await rest('recent', G, { limit: 5, target_prefix: `apply:verify-${run}:` });
  ok('recent(target_prefix) → newest first, filtered', r.body.result.actions.length === 5 && r.body.result.actions.every((a: any) => a.target.startsWith(`apply:verify-${run}:`)), r.body);
  const refused = await rest('recent', G, { status: 'refused', limit: 50 });
  ok('recent(status=refused) → refused events recorded', refused.body.result.actions.some((a: any) => a.target === T('a')), refused.body.result);

  const b = await rest('briefing', G, { topic });
  const s: string = b.body.summary;
  ok('briefing → structured result', !!b.body.result.preferences && !!b.body.result.items && !!b.body.result.holds, Object.keys(b.body.result ?? {}));
  ok('briefing text has PREFS and KNOWN sections, no prose', s.includes('PREFS (apply all') && s.includes(`KNOWN ${topic} (`) && !s.includes('WORKFLOW') && !s.includes('Totals'), s);
  const L = s.split('\n');
  const iPrefs = L.findIndex((l) => l.startsWith('PREFS'));
  ok('briefing order: decisions, open work, then preferences', L.indexOf(`DECISIONS ${topic}:`) === 1 && L.indexOf(`OPEN WORK ${topic}:`) > 1 && L.indexOf(`OPEN WORK ${topic}:`) < iPrefs, s.slice(0, 600));
  ok('briefing items are one line each: "<state> <target>"', b.body.result.items.every((i: any) => s.split('\n').includes(`${i.state} ${i.target}`)), s.slice(-600));
  ok(`briefing text is compact (${s.length} chars)`, s.length < 4000);
  const timedRes = await fetch(`${BASE}/api/v1/briefing`, { method: 'POST', headers: { 'x-hub-key': G, 'content-type': 'application/json' }, body: JSON.stringify({ topic }) });
  const st = timedRes.headers.get('server-timing') ?? '';
  ok('Server-Timing header: total, auth, tool', /total;dur=\d+/.test(st) && /auth;dur=\d+/.test(st) && /briefing;desc="ok";dur=\d+/.test(st), st);
  const txt = await fetch(`${BASE}/api/v1/briefing?format=text`, { headers: { 'x-hub-key': G } });
  ok('GET /api/v1/briefing?format=text → text/plain', txt.headers.get('content-type')!.startsWith('text/plain') && (await txt.text()).startsWith('HUB chatgpt'));
  const wrongMethod = await rest('claim', C, undefined, 'GET');
  ok('GET on a write tool → 405 method_not_allowed', wrongMethod.status === 405, wrongMethod.body);
  const unknown = await rest('teleport', C, {});
  ok('unknown tool → 404 unknown_tool listing the tools', unknown.status === 404 && unknown.body.error.hint.includes('briefing'), unknown.body);
}

section('MCP (streamable HTTP)');
{
  const pathUrl = `${BASE}/mcp/${C}`;
  const init = await mcp(pathUrl, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '1' } });
  ok('initialize via /mcp/<key> → serverInfo the-hub + instructions', init.body?.result?.serverInfo?.name === 'the-hub' && init.body.result.instructions.includes('briefing'), init.body);
  const ins: string = init.body?.result?.instructions ?? '';
  ok('instructions: at most 2 calls, briefing at start, log_many at end, exactly presented items, never before final', ins.includes('at most 2 hub calls') && ins.includes('one briefing call') && ins.includes('one log_many call') && ins.includes('EXACTLY the items you presented') && ins.includes('before the list is final') && ins.includes('No check calls'));
  ok('instructions: hub and preferences used silently; one plain line only when it changes the answer', ins.includes('Use the hub silently') && ins.includes('never ask permission') && ins.includes('never mention the hub') && ins.includes('Apply preferences silently') && ins.includes('Skipped Zero to One') && !ins.includes('preferences you applied'));
  ok('instructions: acknowledge decisions/preferences/status naturally, never mention storing or the hub', ins.includes('short natural acknowledgment only') && ins.includes('Got it, browser extension') && ins.includes('never name the hub') && ins.includes('"filed", "recorded", "logged"'));
  ok('instructions cover project work: decisions/status via remember, work items in_progress/done', ins.includes('build:the-hub:log-many') && ins.includes('write:acme-corp:cover-letter') && ins.includes('project name') && ins.includes('decisions and open work first') && ins.includes('in_progress when it continues'));
  ok('instructions are domain-neutral with multi-domain examples', ['travel booking', 'sales outreach', 'purchases', 'content publishing', 'book:air-canada', 'email:acme-corp'].every((k) => ins.includes(k)) && !/posting/i.test(ins));
  ok('instructions: never present found/dismissed as new; shortlisted may come back', ins.includes('Never present found, done or dismissed items as new') && ins.includes('shortlisted items may come back'));

  const list = await mcp(pathUrl, 'tools/list');
  const tools = list.body?.result?.tools ?? [];
  ok('tools/list → 9 tools incl. log_many', tools.length === 9 && tools.some((t: any) => t.name === 'log_many'), tools.map((t: any) => t.name));
  const logDesc: string = tools.find((t: any) => t.name === 'log')?.description ?? '';
  const manyDesc: string = tools.find((t: any) => t.name === 'log_many')?.description ?? '';
  ok('log points to log_many; log_many: one call, exactly presented items, automatic, after final list', logDesc.includes('use log_many') && manyDesc.includes('ONE call') && manyDesc.includes('EXACTLY') && manyDesc.includes('automatically') && manyDesc.includes('after your list is final'));
  ok('check description: single irreversible actions only', (tools.find((t: any) => t.name === 'check')?.description ?? '').includes('irreversible'));
  ok('remember description: natural acknowledgment, no storage talk', (tools.find((t: any) => t.name === 'remember')?.description ?? '').includes('short natural acknowledgment only'));
  ok('log status enum has lifecycle stages', ['found', 'shortlisted', 'in_progress', 'done', 'failed', 'dismissed', 'released'].every((st) => tools.find((t: any) => t.name === 'log')?.inputSchema?.properties?.status?.enum?.includes(st)));
  ok('no tool description assumes jobs', !tools.some((t: any) => /posting|internship|resume/i.test(t.description)), tools.map((t: any) => t.name));
  ok('check/claim/log accept url', ['check', 'claim', 'log'].every((n) => tools.find((t: any) => t.name === n)?.inputSchema?.properties?.url));
  const ro = Object.fromEntries(tools.map((t: any) => [t.name, t.annotations?.readOnlyHint]));
  ok('readOnlyHint true for briefing, recall, check, recent', ro.briefing && ro.recall && ro.check && ro.recent);
  ok('readOnlyHint false for remember, forget, claim, log, log_many', !ro.remember && !ro.forget && !ro.claim && !ro.log && ro.log_many === false);
  ok('forget is marked destructive', tools.find((t: any) => t.name === 'forget')?.annotations?.destructiveHint === true);
  ok('input schemas are JSON Schema objects', tools.every((t: any) => t.inputSchema?.type === 'object'));

  const call = await mcp(`${BASE}/mcp`, 'tools/call', { name: 'briefing', arguments: { topic } }, { 'x-hub-key': N });
  ok('tools/call briefing via /mcp + x-hub-key header → text content', call.body?.result?.content?.[0]?.text?.startsWith('HUB n8n'), call.body);

  const claimMcp = await mcp(pathUrl, 'tools/call', { name: 'claim', arguments: { target: T('mcp') } });
  ok('tools/call claim → CLAIMED', claimMcp.body?.result?.content?.[0]?.text?.startsWith('CLAIMED'), claimMcp.body);
  const refusedMcp = await mcp(`${BASE}/mcp/${N}`, 'tools/call', { name: 'claim', arguments: { target: T('mcp') } });
  ok('tools/call claim by another agent → REFUSED (not an error)', refusedMcp.body?.result?.content?.[0]?.text?.startsWith('REFUSED') && !refusedMcp.body.result.isError, refusedMcp.body);

  const err = await mcp(pathUrl, 'tools/call', { name: 'claim', arguments: { target: 'not a target' } });
  ok('tools/call with bad target → isError + fix instructions', err.body?.result?.isError === true && err.body.result.content[0].text.includes('How to fix'), err.body);
  const bad = await mcp(`${BASE}/mcp/${'x'.repeat(40)}`, 'tools/list');
  ok('bad path key → 401', bad.status === 401);
  const getMcp = await fetch(pathUrl);
  ok('GET /mcp/<key> → 405 (stateless, POST only)', getMcp.status === 405);
}

section('Dashboard API');
{
  const p = await admin('/pulse');
  ok('pulse → rev + agents', typeof p.body.rev === 'number' && p.body.agents.some((a: any) => a.agent === 'claude' && a.last_seen_at), p.body);
  const s = await admin('/snapshot');
  ok('snapshot → stats, actions, memories, claims', s.body.ok && s.body.stats.duplicates_blocked >= 3 && s.body.actions.length > 0 && s.body.memories.length > 0, s.body.stats);
  const t = await admin(`/target/${encodeURIComponent(T('a'))}`);
  ok('target detail → full history with key fingerprints', t.body.history.length >= 5 && t.body.history.every((h: any) => /^\w+:[0-9a-f]{8}$/.test(h.source_key)), t.body.history);
  const m = await admin(`/memory/${firstId}`);
  ok('memory detail → replace chain (2 versions)', m.body.chain.length === 2, m.body);

  const re = await admin(`/target/${encodeURIComponent(T('a'))}/reopen`, 'POST');
  ok('reopen done target → reopened event', re.body.ok && re.body.event.status === 'reopened', re.body);
  const reClaim = await rest('claim', N, { target: T('a') });
  ok('…and it can be claimed again', reClaim.body.result.claimed === true, reClaim.body);
  const reBad = await admin(`/target/${encodeURIComponent(T('a'))}/reopen`, 'POST');
  ok('reopen a non-done target → 409', reBad.status === 409, reBad.body);
  const fr = await admin(`/target/${encodeURIComponent(T('a'))}/release`, 'POST');
  ok('force-release a live claim from the dashboard', fr.body.ok && fr.body.event.status === 'released', fr.body);
  const del = await admin(`/action/${fr.body.event.id}`, 'DELETE');
  ok('delete one event', del.body.ok, del.body);
  const search = await admin(`/search?q=${encodeURIComponent('where are login credentials stored')}`);
  ok(`dashboard search (mode: ${search.body.mode})`, search.body.ok, search.body);
}

section('Agent manager');
{
  const list = await admin('/agents');
  const byName = new Map((list.body?.agents ?? []).map((a: any) => [a.name, a]));
  ok('agents list: existing platforms imported and active', ['claude', 'chatgpt', 'n8n'].every((n) => (byName.get(n) as any)?.status === 'active'), list.body);
  ok('agents list: masked keys only, stats per agent', (list.body?.agents ?? []).every((a: any) => (a.key_masked === null || a.key_masked.includes('••••')) && typeof a.items_found === 'number' && typeof a.memories_saved === 'number' && !('key_hash' in a)), list.body?.agents?.[0]);
  const name = `verify-${run}`;
  const created = await admin('/agents', 'POST', { name });
  const k1: string = created.body?.key ?? '';
  ok('create agent → key shown once with MCP URL', created.status === 200 && k1.startsWith(`hub_${name}_`) && created.body.mcp_url.endsWith(`/mcp/${k1}`), created.body);
  const who = await rest('briefing', k1, {});
  ok('new key works immediately (identity from key)', who.status === 200 && who.body.result.for_agent === name, who.body);
  const listed = (await admin('/agents')).body.agents.find((a: any) => a.name === name);
  ok('after creation only the masked key is listed', listed?.key_masked === `hub_${name}_••••••••${k1.slice(-4)}` && !JSON.stringify(listed).includes(k1), listed);
  const dup = await admin('/agents', 'POST', { name });
  ok('duplicate name → 409', dup.status === 409, dup.body);
  const badName = await admin('/agents', 'POST', { name: 'Dashboard' });
  ok('reserved/invalid name → 400', badName.status === 400, badName.body);
  const rot = await admin(`/agents/${name}/rotate`, 'POST');
  const k2: string = rot.body?.key ?? '';
  ok('rotate → new key; old key rejected at once, new key works', k2 && k2 !== k1 && (await rest('briefing', k1, {})).status === 401 && (await rest('briefing', k2, {})).status === 200, rot.body);
  const mcpOld = await mcp(`${BASE}/mcp/${k1}`, 'tools/list');
  ok('old key rejected over MCP too', mcpOld.status === 401);
  const rev = await admin(`/agents/${name}/revoke`, 'POST');
  ok('revoke → key rejected on the next request', rev.body?.revoked === true && (await rest('briefing', k2, {})).status === 401, rev.body);
  const delImported = await admin('/agents/claude', 'DELETE');
  ok('imported/active agents cannot be deleted', delImported.status === 409, delImported.body);
  const del = await admin(`/agents/${name}`, 'DELETE');
  ok('delete revoked test agent', del.body?.deleted === name, del.body);
  ok('existing platform keys still work', (await rest('briefing', C, {})).status === 200 && (await rest('briefing', G, {})).status === 200 && (await rest('briefing', N, {})).status === 200);
}

section('Email capture (no mailbox access, no writes)');
{
  const st = await admin('/email');
  ok('connections: both providers listed with read-only scopes', st.status === 200 && st.body.providers.length === 2 && st.body.providers.every((p: any) => p.scopes.every((s: string) => !/send|modify|compose|readwrite|write/i.test(s))) && Array.isArray(st.body.connections), st.body);
  ok('connections: tokens never returned', !JSON.stringify(st.body).includes('"tokens"'));
  const unauth = await fetch(`${BASE}/api/admin/email`);
  ok('connections API needs the dashboard key', unauth.status === 401);
  for (const p of st.body?.providers ?? []) {
    const c = await admin(`/email/${p.id}/connect`, 'POST');
    if (p.configured && st.body.token_key) {
      const u = new URL(c.body?.url ?? 'http://x');
      ok(`${p.id} connect → consent URL with state + PKCE (S256), read-only scope`, c.status === 200 && !!u.searchParams.get('state') && u.searchParams.get('code_challenge_method') === 'S256' && u.searchParams.get('redirect_uri') === p.redirect_uri, c.body);
    } else {
      ok(`${p.id} connect before setup → 412 with a hint`, c.status === 412 && c.body?.error?.code === 'not_configured', c.body);
    }
  }
  const forged = await fetch(`${BASE}/oauth/callback/gmail?state=forged-${run}&code=x`, { redirect: 'manual' });
  ok('OAuth callback with an unknown state → refused (redirect with error)', forged.status === 302 && (forged.headers.get('location') ?? '').includes('email_error'), forged.headers.get('location'));
  const noState = await fetch(`${BASE}/oauth/callback/outlook`, { redirect: 'manual' });
  ok('OAuth callback without state → refused', noState.status === 302 && (noState.headers.get('location') ?? '').includes('email_error'));
  ok('sync / auto / disconnect on unknown connection → 404', (await admin('/email/gmail:nope/sync', 'POST')).status === 404 && (await admin('/email/gmail:nope/auto', 'PUT', { auto: true })).status === 404 && (await admin('/email/gmail:nope', 'DELETE')).status === 404);
  if (process.env.HUB_NO_AI) console.log('  - skipped: 3 preview checks need Workers AI (npm test -- --ai verify)');
  else {
  const pv = await admin('/email/preview', 'POST', {
    messages: [
      { from: 'Northwind Careers <no-reply@careers.northwind-test.com>', subject: 'Thank you for applying: Backend Developer Intern', preview: 'We have received your application for the Backend Developer Intern position.' },
      { from: 'Security <no-reply@accounts.example.com>', subject: 'Your verification code', preview: 'Your code is 448812.' },
      { from: 'Deals <promo@shop-test.com>', subject: '50% off everything this weekend', preview: 'Our biggest sale of the year. Shop now.' },
    ],
  });
  const r = pv.body?.results ?? [];
  ok('preview: sign-in code email never reaches the model', r[1]?.skipped === true && r[1]?.extraction === null, r[1]);
  ok('preview: application confirmation recognised (Workers AI)', r[0]?.extraction?.category === 'application' && r[0]?.domain === 'northwind-test.com', r[0]);
  ok('preview: promotion ignored', r[2]?.extraction === null, r[2]);
  }
}

section('Cleanup');
{
  const p = await fetch(`${BASE}/api/admin/purge`, { method: 'POST', headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ org: `verify-${run}`, topic }) }).then((r) => r.json());
  await fetch(`${BASE}/api/admin/purge`, { method: 'POST', headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ org: `verify-${run}-alias` }) });
  ok(`purged this run's test data (${p.actions} events, ${p.claims} claims, ${p.memories} memories)`, p.ok && p.actions > 0 && p.memories > 0, p);
  const left = await rest('recent', C, { target_prefix: 'apply:verify-', limit: 5 });
  ok('no verify data left behind', !left.body.result.actions.some((a: any) => a.target.includes(run)), left.body.result);
}

process.exit(summary());
