// scripts/salesforce-smoke.ts, run against the in-memory Salesforce only.
import { smoke } from '../scripts/salesforce-smoke.ts';
import { ok, section, summary } from '../scripts/lib.ts';
import { forgetSessions, transport } from '../src/crm/salesforce.ts';
import type { Env } from '../src/env.ts';
import { FAKE_HOST, FAKE_ORG, fake, fakeSalesforce, resetFake } from './fake-salesforce.ts';

transport.fetch = fakeSalesforce;
const env = { SF_LOGIN_URL: FAKE_HOST, SF_CLIENT_ID: 'id', SF_CLIENT_SECRET: 's', SF_ORG_ID: FAKE_ORG } as Env;
const run = async (e: Env = env) => {
  forgetSessions();
  return smoke(e, () => {}).then(
    () => '',
    (err) => String(err.message),
  );
};
const changed = () => fake.requests.some((r) => r.method !== 'GET' && r.path !== '/composite');

section('Smoke test script');
resetFake();
ok('passes and leaves nothing behind', (await run()) === '' && fake.people.length === 0 && fake.tasks.length === 0 && changed(), { people: fake.people, tasks: fake.tasks });
resetFake({ orgType: 'Enterprise Edition' });
ok('not Developer Edition: stops before changing anything', (await run()).includes('Developer Edition') && !changed());
resetFake();
ok('a different org: stops', (await run({ ...env, SF_ORG_ID: '00Dzz0000000000' })) !== '' && !changed());
resetFake({ people: [{ id: '003x', type: 'contact', email: 'smoke-test@example.com', name: 'Real', owner: 'o' }] });
ok('the address already exists: stops, and leaves that record', (await run()) !== '' && !changed() && fake.people.length === 1);

process.exit(summary());
