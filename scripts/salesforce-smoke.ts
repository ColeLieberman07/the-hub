// Manual check of the Salesforce connector against a real Developer Edition org:
//   node scripts/salesforce-smoke.ts --run
// Reads SF_LOGIN_URL, SF_CLIENT_ID, SF_CLIENT_SECRET and SF_ORG_ID from .dev.vars.
// Creates one made-up Contact and one Task and deletes both. It stops before
// changing anything unless the org is the one named and is Developer Edition.
// The run-as user needs, for this test only, to create and delete Contacts and delete
// Tasks (see docs/SALESFORCE.md).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { api, salesforce } from '../src/crm/salesforce.ts';
import type { CrmCall } from '../src/crm/types.ts';
import type { Env } from '../src/env.ts';

export const SMOKE_EMAIL = 'smoke-test@example.com';

export async function smoke(env: Env, say: (line: string) => void): Promise<void> {
  if (!salesforce.configured(env)) throw new Error('Set SF_LOGIN_URL, SF_CLIENT_ID, SF_CLIENT_SECRET and SF_ORG_ID.');
  const call = (): CrmCall => ({ env, signal: AbortSignal.timeout(15_000) });
  const must = (cond: boolean, what: string) => {
    if (!cond) throw new Error(`Failed: ${what}`);
    say(`ok  ${what}`);
  };

  // Signing in already refuses any org but SF_ORG_ID.
  const org = await salesforce.check(call());
  must(org.orgId.slice(0, 15) === env.SF_ORG_ID!.slice(0, 15), 'signed in to the org named in SF_ORG_ID');
  must(org.orgType === 'Developer Edition', 'the org is Developer Edition');
  must((await salesforce.find(call(), SMOKE_EMAIL)).length === 0, `nobody has ${SMOKE_EMAIL} yet (delete that record first if this fails)`);

  const ref = `hw_smoke${Date.now().toString(36)}`;
  let contactId: string | null = null;
  let taskId: string | null = null;
  try {
    contactId = (await api<{ id: string }>(call(), '/sobjects/Contact', { method: 'POST', body: { LastName: 'Hub Smoke Test', Email: SMOKE_EMAIL } })).id;
    const found = await salesforce.find(call(), SMOKE_EMAIL);
    must(found.length === 1 && found[0]!.id === contactId && found[0]!.lastActivityAt === null, 'lookup finds the new Contact, with no activity');
    taskId = await salesforce.write(call(), found[0]!, { ref, target: 'email:smoke:test', person: 'owner', agent: 'smoke', doneAt: Date.now(), receipt: 'smoke-receipt' });
    must((await salesforce.findWritten(call(), ref)) === taskId, 'the Task is found again by its reference');
    must((await salesforce.find(call(), SMOKE_EMAIL))[0]!.lastActivityAt === null, 'the hub’s own Task does not count as recent activity');
  } finally {
    taskId ??= await salesforce.findWritten(call(), ref).catch(() => null);
    for (const [type, id] of [['Task', taskId], ['Contact', contactId]] as const) {
      if (!id) continue;
      await api(call(), `/sobjects/${type}/${id}`, { method: 'DELETE' }).then(
        () => say(`deleted the ${type} it created`),
        () => say(`COULD NOT DELETE ${type} ${id}: delete it by hand`),
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv.includes('--run')) {
    console.log('This changes a real Salesforce org. Read the top of this file, then run it with --run.');
    process.exitCode = 1;
  } else await main();
}

async function main(): Promise<void> {
  const vars = Object.fromEntries(
    readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
      .split('\n')
      .flatMap((line) => {
        const m = line.match(/^\s*(SF_[A-Z_]+)\s*=\s*(.*?)\s*$/);
        return m ? [[m[1]!, m[2]!.replace(/^(["'])(.*)\1$/, '$2')]] : [];
      }),
  );
  await smoke(vars as unknown as Env, console.log).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
