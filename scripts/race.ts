// Concurrency proof: fire two claims on the same target at the same instant,
// from two different agents, and confirm exactly one wins and the other is
// recorded as a 'refused' event. Repeats over several fresh targets.
//   node scripts/race.ts [base-url] [rounds]
import { BASE, keys, ok, rest, section, summary } from './lib.ts';

const rounds = Number(process.argv[3] ?? 10);
const run = Date.now().toString(36);
console.log(`Race test against ${BASE}: ${rounds} rounds, 2 simultaneous claims each`);

section('Simultaneous claims');
let claudeWins = 0;
let n8nWins = 0;
let attempt = 0;
for (let i = 1; i <= rounds; i++) {
  const target = `apply:race-${run}:round-${i}-${++attempt}`;
  // Both requests are created before either is awaited, so they hit the edge together.
  const [a, b] = await Promise.all([
    rest('claim', keys.HUB_KEY_CLAUDE, { target, note: 'race: claude' }),
    rest('claim', keys.HUB_KEY_N8N, { target, note: 'race: n8n' }),
  ]);
  // A key still inside its write rate-limit window (say, straight after verify) isn't a lost race:
  // wait for the window to pass and replay the round on a fresh target.
  if (a.status === 429 || b.status === 429) {
    console.log(`  … rate limited (${a.status === 429 ? 'claude' : 'n8n'} key); waiting 61 s and replaying round ${i}`);
    await new Promise((r) => setTimeout(r, 61_000));
    i--;
    continue;
  }
  const winners = [a, b].filter((r) => r.body?.result?.claimed === true);
  const losers = [a, b].filter((r) => r.body?.result?.status === 'refused');

  const history = await rest('check', keys.HUB_KEY_CHATGPT, { target });
  const events = history.body.result.history as Array<{ status: string; agent: string }>;
  const claimed = events.filter((e) => e.status === 'claimed');
  const refused = events.filter((e) => e.status === 'refused');

  if (a.body?.result?.claimed) claudeWins++;
  else if (b.body?.result?.claimed) n8nWins++;
  ok(
    `round ${String(i).padStart(2)}: 1 winner (${claimed[0]?.agent ?? '?'}), 1 refused (${refused[0]?.agent ?? '?'}); history = [${events.map((e) => `${e.status}:${e.agent}`).join(', ')}]`,
    winners.length === 1 && losers.length === 1 && claimed.length === 1 && refused.length === 1 && claimed[0]!.agent !== refused[0]!.agent && history.body.result.holder === claimed[0]!.agent,
    { a: a.body, b: b.body },
  );
}
console.log(`\nWins: claude ${claudeWins}, n8n ${n8nWins} (either may win; exactly one must)`);
const purge = await fetch(`${BASE}/api/admin/purge`, { method: 'POST', headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ org: `race-${run}` }) }).then((r) => r.json());
console.log(`cleanup: removed ${purge.actions} race events`);
process.exit(summary());
