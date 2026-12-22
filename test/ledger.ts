// Action ledger behaviour: receipts, final done, unknown outcomes, contacts, steps, counting.
import { admin, BASE, keys, mcp, ok, rest, section, summary } from '../scripts/lib.ts';
import { openDb } from './db.ts';

const C = keys.HUB_KEY_CLAUDE;
const G = keys.HUB_KEY_CHATGPT;
const N = keys.HUB_KEY_N8N;
const T = (item: string) => `email:acme:${item}`;
const claim = (k: string, target: string, more: object = {}) => rest('claim', k, { target, ...more });
const log = (k: string, target: string, status: string, more: object = {}) => rest('log', k, { target, status, ...more });
const state = async (target: string) => (await rest('check', N, { target })).body.result;
const blocked = async () => (await admin('/snapshot')).body.stats.duplicates_blocked as number;
const db = openDb();
/** Make every live hold on an item lapse, as if its TTL had passed. */
const expire = (target: string) => {
  db.prepare(`UPDATE ledger SET expires_at = 1000 WHERE target = ? AND state = 'in_progress'`).run(target);
  db.prepare(`UPDATE claims SET expires_at = 1000 WHERE target = ? AND state IN ('claimed','in_progress')`).run(target);
};

section('Receipts and ALREADY DONE');
{
  const t = T('receipt');
  await claim(C, t);
  const done = await log(C, t, 'done', { receipt: 'msg-123' });
  ok('log done stores the receipt', done.body.result.receipt === 'msg-123' && done.body.result.auto_claimed === false, done.body);
  const many0 = await rest('log_many', N, { items: [{ target: T('echo-many'), status: 'done', receipt: 'echo-1' }] });
  const c = await claim(G, t);
  ok('claim by another agent → REFUSED, ALREADY DONE by claude, receipt', c.body.result.claimed === false && c.body.result.reason === 'done' && c.body.result.already_done.receipt === 'msg-123' && c.body.summary.startsWith('REFUSED') && c.body.summary.includes('ALREADY DONE by claude') && c.body.summary.includes('msg-123'), c.body);
  const self = await claim(C, t);
  ok('claim by the same agent (lost response, retry) → ALREADY DONE too', self.body.result.claimed === false && self.body.result.already_done.receipt === 'msg-123', self.body);
  const l = await log(G, t, 'done', { receipt: 'msg-999' });
  ok('log done again → ALREADY DONE, first receipt kept, old fields intact', l.status === 200 && l.body.result.logged === true && l.body.result.already_done.receipt === 'msg-123' && l.body.result.already_found.by === 'claude' && l.body.summary.startsWith('ALREADY FOUND by claude'), l.body);
  const s = await state(t);
  ok('check shows the receipt and the original holder', s.receipt === 'msg-123' && s.holder === 'claude', s);
  const m = await mcp(`${BASE}/mcp/${G}`, 'tools/call', { name: 'claim', arguments: { target: t } });
  ok('same over MCP (REFUSED, not an error)', !m.body.result.isError && m.body.result.content[0].text.includes('ALREADY DONE by claude') && m.body.result.content[0].text.includes('msg-123'), m.body);
  ok('the log answer repeats the receipt it stored', done.body.summary.split('\n').includes('Receipt: msg-123') && many0.body.summary.includes(' receipt: echo-1'), many0.body);
  const viaMcp = await mcp(`${BASE}/mcp/${N}`, 'tools/call', { name: 'log', arguments: { target: T('echo-mcp'), status: 'done', receipt: 'echo-2' } });
  ok('…over MCP too', viaMcp.body.result.content[0].text.includes('Receipt: echo-2'), viaMcp.body);
  ok('…and no receipt line when none was given', !(await log(N, T('echo-none'), 'done')).body.summary.toLowerCase().includes('receipt:'));
  const late = T('late-receipt');
  await log(C, late, 'done');
  await log(C, late, 'done', { receipt: 'late-1' });
  ok('the same agent can add a receipt afterwards', (await state(late)).receipt === 'late-1');
  const many = await rest('log_many', N, { items: [{ target: T('many'), status: 'done', receipt: 'm-1' }, { target: t, status: 'done' }, { target: T('many-2'), status: 'found' }] });
  ok('log_many: receipt stored, repeat → ALREADY DONE line, one line per item', many.body.result.items[0].receipt === 'm-1' && many.body.result.items[1].already_done.receipt === 'msg-123' && many.body.summary.split('\n').length === 4 && many.body.summary.includes('ALREADY DONE by claude'), many.body);
}

section('Agents can never reopen a done item');
{
  for (const [who, k] of [['the agent that did it', C], ['another agent', G]] as const) {
    const t = T(`final-${who.length}`);
    await claim(C, t);
    await log(C, t, 'done', { receipt: 'final-1' });
    const rel = await log(k, t, 'released');
    ok(`${who}: released → 409, says ALREADY DONE`, rel.status === 409 && rel.body.error.code === 'not_holder' && rel.body.error.message.includes('ALREADY DONE'), rel.body);
    const fail = await log(k, t, 'failed', { note: 'timed out' });
    ok(`${who}: failed → 409 conflict with the receipt`, fail.status === 409 && fail.body.error.code === 'conflict' && fail.body.error.details.already_done.receipt === 'final-1', fail.body);
    const prog = await log(k, t, 'in_progress');
    ok(`${who}: in_progress → 409 conflict`, prog.status === 409 && prog.body.error.code === 'conflict', prog.body);
    const many = await rest('log_many', k, { items: ['released', 'failed', 'in_progress', 'found', 'shortlisted', 'dismissed'].map((status) => ({ target: t, status })) });
    ok(`${who}: every status through log_many leaves it done`, many.status === 200 && (await state(t)).state === 'done', many.body);
    const c = await claim(k, t);
    ok(`${who}: still can't be claimed, receipt intact`, c.body.result.claimed === false && c.body.result.already_done.receipt === 'final-1', c.body);
  }
  const t = T('final-21');
  const re = await admin(`/target/${encodeURIComponent(t)}/reopen`, 'POST', {});
  ok('the owner can reopen it from the dashboard', re.status === 200 && (await claim(G, t)).body.result.claimed === true, re.body);
}

section('Unknown outcomes');
{
  const t = T('unknown');
  const first = await claim(C, t);
  ok('first claim has no outcome_unknown', first.body.result.claimed && first.body.result.outcome_unknown === undefined, first.body);
  const retry = await claim(C, t);
  ok('same agent claims again without an outcome → renewed + outcome_unknown + VERIFY', retry.body.result.renewed === true && retry.body.result.outcome_unknown === true && retry.body.summary.includes('VERIFY BEFORE ACTING'), retry.body);
  const e = T('expired');
  await claim(C, e);
  expire(e);
  ok('check on an expired hold says so', (await state(e)).outcome_unknown === true && (await state(e)).state === 'expired');
  const take = await claim(G, e);
  ok('takeover of an expired claim → outcome_unknown, names the earlier agent', take.body.result.claimed && take.body.result.took_over_from === 'claude' && take.body.result.outcome_unknown === true && take.body.result.previous_attempt.by === 'claude', take.body);
  await log(G, e, 'released');
  ok('released without checking → the next agent is still warned', (await claim(N, e)).body.result.outcome_unknown === true);
  await log(N, e, 'failed', { note: 'checked: never sent' });
  ok('a logged outcome clears the warning', (await claim(C, e)).body.result.outcome_unknown === undefined);
  const w = T('work');
  await log(C, w, 'in_progress');
  await log(C, w, 'in_progress');
  await log(C, w, 'released');
  ok('extending in_progress work is not an unknown attempt', (await claim(G, w)).body.result.outcome_unknown === undefined);
  const f = T('forced');
  await claim(C, f);
  await admin(`/target/${encodeURIComponent(f)}/release`, 'POST', {});
  ok('force-released from the dashboard → the next agent is warned', (await claim(G, f)).body.result.outcome_unknown === true);
  const tools = (await mcp(`${BASE}/mcp/${C}`, 'tools/list')).body.result.tools as Array<{ name: string; description: string }>;
  const d = tools.find((x) => x.name === 'claim')!.description;
  ok('claim tool text: verify before acting when outcome_unknown is true', d.includes('If outcome_unknown is true') && d.includes('VERIFY BEFORE ACTING'), d);
  const init = await mcp(`${BASE}/mcp/${C}`, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  ok('server instructions say the same', init.body.result.instructions.includes('outcome_unknown') && init.body.result.instructions.includes('verify before acting'));
}

section('Contacts');
{
  const jane = 'jane@contacts.test';
  await claim(C, T('jane-intro'), { contact: jane });
  const held = await claim(G, 'email:acme-sales:hello-jane', { contact: ' Jane@Contacts.test ' });
  ok('same person, other item and entity, while held → REFUSED', held.body.result.claimed === false && held.body.result.held_by === 'claude' && held.body.result.resolution.matched_contact.existing_target === T('jane-intro'), held.body);
  await log(C, T('jane-intro'), 'done', { receipt: 'jane-1' });
  const done = await log(G, T('jane-first-touch'), 'done', { contact: jane });
  ok('log done for the same person under another name → ALREADY DONE', done.body.result.already_done?.receipt === 'jane-1', done.body);
  const bob = await claim(G, T('jane-intro'), { contact: 'bob@contacts.test' });
  ok('same item name for someone else → refused, told to use another name', bob.body.result.claimed === false && bob.body.summary.includes('different contact') && bob.body.result.already_done === undefined, bob.body);
  ok('…and with its own name it goes through', (await claim(G, T('bob-intro'), { contact: 'bob@contacts.test' })).body.result.claimed === true);
  const lapsed = 'lapsed@contacts.test';
  await claim(C, T('lapsed-a'), { contact: lapsed });
  expire(T('lapsed-a'));
  const over = await claim(G, T('lapsed-b'), { contact: lapsed });
  ok('expired claim on a contact, new name → outcome_unknown', over.body.result.claimed === true && over.body.result.outcome_unknown === true, over.body);
  const many = await rest('log_many', N, { items: [{ target: T('dup-1'), status: 'done', contact: 'twice@contacts.test' }, { target: T('dup-2'), status: 'done', contact: 'twice@contacts.test' }] });
  ok('same contact twice in one log_many → second is ALREADY DONE', !many.body.result.items[0].already_done && !!many.body.result.items[1].already_done, many.body);
  ok('contact must be an email address → 400', (await claim(C, T('bad'), { contact: 'Jane Doe' })).status === 400);
}

section('Steps');
{
  const t = T('jane-intro');
  const s1 = await claim(G, t, { step: 'follow-up-1' });
  ok('a follow-up step on a done item can be claimed', s1.body.result.claimed === true && s1.body.result.step === 'follow-up-1', s1.body);
  ok('the same step is held against others', (await claim(N, t, { step: 'follow-up-1' })).body.result.held_by === 'chatgpt');
  const brief = await rest('briefing', N, {});
  ok('briefing lists the step hold', brief.body.result.holds.some((h: any) => h.target === t && h.step === 'follow-up-1'), brief.body.result.holds);
  await log(G, t, 'done', { step: 'follow-up-1', receipt: 'f-1' });
  const again = await claim(N, T('ping-jane'), { step: 'follow-up-1', contact: 'jane@contacts.test' });
  ok('done step → ALREADY DONE, also by contact under another name', again.body.result.already_done?.receipt === 'f-1', again.body);
  const s = await state(t);
  ok('the item itself stays done with its own receipt', s.state === 'done' && s.receipt === 'jane-1' && s.steps?.[0]?.receipt === 'f-1', s);
  ok('a malformed step → 400', (await claim(C, t, { step: 'Reminder 2' })).status === 400);
}

section('Reopening and releasing one step (dashboard)');
{
  const t = T('step-admin');
  const path = `/target/${encodeURIComponent(t)}`;
  const steps = async () => Object.fromEntries(((await state(t)).steps ?? []).map((s: any) => [s.step, s]));
  await log(C, t, 'done', { receipt: 'base-1' });
  await log(C, t, 'done', { step: 'one', receipt: 'one-1' });
  await log(C, t, 'done', { step: 'two', receipt: 'two-1' });

  const re = await admin(`${path}/reopen`, 'POST', { step: 'one' });
  ok('reopen a done step → reopened event for that step', re.status === 200 && re.body.event.status === 'reopened' && re.body.event.step === 'one', re.body);
  const s = await steps();
  ok('only that step is free; the item and the other step stay done', s.one.state === 'reopened' && s.one.receipt === null && s.two.state === 'done' && s.two.receipt === 'two-1' && (await state(t)).receipt === 'base-1' && (await claim(G, t)).body.result.reason === 'done' && (await claim(G, t, { step: 'two' })).body.result.reason === 'done', s);
  const c = await claim(G, t, { step: 'one' });
  ok('the reopened step can be claimed, with no unknown outcome', c.body.result.claimed === true && c.body.result.outcome_unknown === undefined, c.body);
  ok('reopen a step that is not done → 409', (await admin(`${path}/reopen`, 'POST', { step: 'one' })).status === 409);

  const rel = await admin(`${path}/release`, 'POST', { step: 'one' });
  ok('release a held step → released event for that step', rel.status === 200 && rel.body.event.status === 'released' && rel.body.event.step === 'one' && rel.body.event.note.includes('chatgpt'), rel.body);
  ok('the item and the other step are still done', (await state(t)).state === 'done' && (await steps()).two.state === 'done');
  const next = await claim(N, t, { step: 'one' });
  ok('the next agent can claim it and is told to verify first', next.body.result.claimed === true && next.body.result.outcome_unknown === true, next.body);
  await admin(`${path}/release`, 'POST', { step: 'one' });
  ok('release a step nobody holds → 409; a done step → 409', (await admin(`${path}/release`, 'POST', { step: 'one' })).status === 409 && (await admin(`${path}/release`, 'POST', { step: 'two' })).status === 409);
}

section('Counting blocked duplicates');
{
  const t = T('count');
  const delta = async (fn: () => Promise<unknown>) => {
    const before = await blocked();
    await fn();
    return (await blocked()) - before;
  };
  await claim(C, t);
  ok('claim on a held item counts', (await delta(() => claim(G, t))) === 1);
  ok('log done on a held item counts', (await delta(() => log(G, t, 'done'))) === 1);
  await log(C, t, 'done', { receipt: 'c-1' });
  ok('claim after done counts', (await delta(() => claim(G, t))) === 1);
  ok('another agent logging done counts', (await delta(() => log(G, t, 'done'))) === 1);
  ok('the same agent repeating its own log does not', (await delta(() => log(C, t, 'done', { receipt: 'c-1' }))) === 0);
  ok('the same agent doing it twice (new receipt) counts', (await delta(() => log(C, t, 'done', { receipt: 'c-2' }))) === 1);
  ok('failed on done is refused, not counted', (await delta(() => log(C, t, 'failed'))) === 0);
  const ev = (await rest('recent', C, { status: 'refused', target_prefix: t })).body.result.actions;
  ok('blocked events keep who tried and who had done it', ev.length === 7 && ev.every((e: any) => e.blocked_by === 'claude' && e.block_reason), ev);
}

section('Rows written by the previous Worker version');
{
  const now = Date.now();
  const put = db.prepare(`INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at) VALUES (?, ?, 'claude', 'claude:old', ?, ?, ?, ?)`);
  put.run(T('old-done'), 'done', 'tok-a', now, null, now);
  put.run(T('old-held'), 'claimed', 'tok-b', now, now + 600_000, now);
  ok('done without a ledger row is still final', (await claim(G, T('old-done'))).body.result.reason === 'done');
  ok('a hold without a ledger row still blocks', (await claim(G, T('old-held'))).body.result.held_by === 'claude');
  ok('its holder can release it', (await log(C, T('old-held'), 'released')).body.result?.logged === true);
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM claims c JOIN ledger l ON l.intent_key = c.target WHERE (c.state = 'done') <> (l.state = 'done')`).get() as { n: number };
  ok('items and ledger agree on every done item', rows.n === 0, rows);
}

process.exit(summary());
