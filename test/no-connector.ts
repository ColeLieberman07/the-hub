// With no connector set up, the tools answer as they did before connectors existed.
import { admin, keys, ok, rest, section, summary } from '../scripts/lib.ts';

const C = keys.HUB_KEY_CLAUDE;
const keysOf = (o: unknown) => Object.keys(o as object).sort().join();

section('No connector turned on');
{
  const t = 'email:globex:jane-doe';
  const claim = await rest('claim', C, { target: t, contact: 'jane@example.com', topic: 'sales' });
  ok('claim: the same fields as ever', claim.body.result.claimed === true && keysOf(claim.body.result) === 'advice,claimed,event_id,expires_at,renewed,status,target', claim.body.result);
  ok('claim: the same text', !/salesforce|crm|connector|not checked/i.test(claim.body.summary), claim.body.summary);
  const done = await rest('log', C, { target: t, status: 'done', receipt: 'sent-1' });
  ok('log: the same fields', keysOf(done.body.result) === 'auto_claimed,event_id,logged,receipt,state,status,target,warnings', done.body.result);
  const many = await rest('log_many', C, { items: [{ target: 'email:globex:bob', status: 'done', receipt: 'sent-2', contact: 'bob@example.com' }] });
  ok('log_many works', many.body.result.logged === 1, many.body);
  await new Promise((r) => setTimeout(r, 500));
  const audit = (await admin('/audit?limit=200')).body.entries as Array<{ kind: string }>;
  ok('nothing about connectors in the audit', audit.every((e) => e.kind !== 'connector'), audit);
  const settings = (await admin('/settings')).body;
  ok('every connector is off', settings.connectors.every((c: { enabled: boolean }) => !c.enabled), settings.connectors);
  const listed = await admin('/connectors');
  ok('the dashboard’s list answers, with or without migration 0011', listed.status === 200 && Array.isArray(listed.body.connectors), listed.body);
}

process.exit(summary());
