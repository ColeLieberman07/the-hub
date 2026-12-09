// Fill a hub with a made-up demo story (fictional companies, people and items)
// so the dashboard has something to show. Every name here is invented.
//
//   node scripts/seed.ts                            local dev database (default)
//   node scripts/seed.ts --remote --wipe-real-data  the deployed database
//
// DESTRUCTIVE: deletes every memory and action in the target database first.
import { createHash, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const remote = process.argv.includes('--remote');
if (remote && !process.argv.includes('--wipe-real-data')) {
  console.error('Refusing to run: --remote DELETES every memory and action on the deployed hub. Add --wipe-real-data if you really mean it.');
  process.exit(1);
}
const where = remote ? '--remote' : '--local';

const now = Date.now();
const min = (m: number) => now - m * 60_000;
// Fingerprints of throwaway demo keys, never of real ones.
const fp = (agent: string) => `${agent}:${createHash('sha256').update(`demo-${agent}`).digest('hex').slice(0, 8)}`;
const KEY = { claude: fp('claude'), chatgpt: fp('chatgpt'), n8n: fp('n8n'), dashboard: 'dashboard:admin' };
type Agent = keyof typeof KEY;
const q = (v: string | number | null | undefined) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);
const ALPH = '23456789abcdefghjkmnpqrstuvwxyz';
const mid = () => 'm_' + [...randomBytes(8)].map((b) => ALPH[b % ALPH.length]).join('');
const sh = (cmd: string) => execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// 1. Remote only: clear stale vectors of the memories about to be deleted.
if (remote) {
  const existing = JSON.parse(sh('npx wrangler d1 execute the-hub --remote --json --command "SELECT id FROM memories"'))[0].results.map((r: { id: string }) => r.id);
  for (let i = 0; i < existing.length; i += 100) sh(`npx wrangler vectorize delete-vectors the-hub-memories --ids ${existing.slice(i, i + 100).join(' ')}`);
  console.log(`cleared ${existing.length} vectors`);
}

const sql: string[] = [
  'DELETE FROM actions;',
  'DELETE FROM claims;',
  'UPDATE memories SET replaces_id = NULL, replaced_by = NULL;',
  'DELETE FROM memories;',
  'DELETE FROM agent_seen;',
  "DELETE FROM sqlite_sequence WHERE name = 'actions';",
];

// 2. Memories.
interface Mem {
  fact: string;
  topic: string;
  kind: string;
  agent: Agent;
  at: number;
  replacedBy?: Mem;
  forgottenAt?: number;
  id?: string;
}
const mem = (fact: string, topic: string, kind: string, agent: Agent, minutesAgo: number, extra: Partial<Mem> = {}): Mem => ({ fact, topic, kind, agent, at: min(minutesAgo), id: mid(), ...extra });

const hooliV2 = mem('Hooli extended its Summer 2027 internship deadline to January 9, 2027.', 'job-search', 'deadline', 'claude', 1150);
const memories: Mem[] = [
  mem('Only paid internships, in Toronto or remote; startups in New York are fine too.', 'job-search', 'preference', 'claude', 8600),
  mem('Prefer backend, infrastructure or ML-platform roles over frontend.', 'job-search', 'preference', 'chatgpt', 7200),
  mem('Aisle seat, no red-eye flights, refundable fares only.', 'travel', 'preference', 'claude', 6100),
  mem('Keep cover letters under 250 words and lead with a shipped project.', 'job-search', 'preference', 'claude', 5800),
  mem('Northwind Summer 2027 applications close January 15, 2027.', 'job-search', 'deadline', 'n8n', 2880),
  mem('Hooli Summer 2027 applications close December 12, 2026.', 'job-search', 'deadline', 'n8n', 7000, { replacedBy: hooliV2 }),
  hooliV2,
  mem('Sam Rivera is the university recruiter at Hooli; met at the campus career fair and asked for a follow-up email.', 'job-search', 'contact', 'claude', 5600),
  mem('Briefing stays a single database round trip; semantic search only runs in recall.', 'the-hub', 'decision', 'claude', 900),
  mem('Agents make at most two hub calls per task: briefing at the start, log_many at the end.', 'the-hub', 'decision', 'chatgpt', 700),
  mem('Status: log_many and request timing shipped; browser extension is next.', 'the-hub', 'fact', 'claude', 120),
  mem('Conference trip to San Francisco is March 14 to 17, 2027.', 'travel', 'fact', 'chatgpt', 4000),
  mem('Only consider companies with fewer than 500 employees.', 'job-search', 'preference', 'claude', 4300, { forgottenAt: min(2800) }),
];
for (const m of memories) {
  sql.push(
    `INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, active, forgotten_at, forgotten_by) VALUES (${q(m.id)}, ${q(m.fact)}, ${q(m.topic)}, ${q(m.kind)}, ${q(m.agent)}, ${q(KEY[m.agent])}, ${m.at}, ${m.replacedBy || m.forgottenAt ? 0 : 1}, ${m.forgottenAt ?? 'NULL'}, ${m.forgottenAt ? q(KEY.claude) : 'NULL'});`,
  );
}
for (const m of memories) {
  if (m.replacedBy) {
    sql.push(`UPDATE memories SET replaced_by = ${q(m.replacedBy.id)} WHERE id = ${q(m.id)};`);
    sql.push(`UPDATE memories SET replaces_id = ${q(m.id)} WHERE id = ${q(m.replacedBy.id)};`);
  }
}

// 3. Events, oldest first. The story: ChatGPT and Claude research the same
// internships; the hub stops ChatGPT from applying where Claude already did.
type Ev = { ago: number; target: string; agent: Agent; status: string; note?: string; topic: string; url?: string; ttl?: number };
const J = 'job-search';
const events: Ev[] = [
  { ago: 8640, target: 'research:northwind:backend-intern-s27', agent: 'chatgpt', status: 'found', note: 'Backend Intern, Summer 2027, Toronto hybrid, C$38-44/hr', topic: J, url: 'https://jobs.example.com/northwind/backend-intern-s27' },
  { ago: 8630, target: 'research:globex:platform-intern-s27', agent: 'chatgpt', status: 'found', note: 'Platform Engineering Intern, remote (Canada), C$40/hr', topic: J, url: 'https://careers.example.org/globex/4411' },
  { ago: 8620, target: 'research:contoso:frontend-intern-s27', agent: 'chatgpt', status: 'dismissed', note: 'Unpaid; user rejected it', topic: J },
  { ago: 7200, target: 'research:initech:data-intern-s27', agent: 'claude', status: 'found', note: 'Data Engineering Intern, Toronto, C$36/hr', topic: J, url: 'https://initech.example.com/careers/data-intern' },
  { ago: 7190, target: 'research:hooli:ml-platform-intern-s27', agent: 'claude', status: 'shortlisted', note: 'ML Platform Intern, New York startup team; deadline Jan 9', topic: J },
  { ago: 4320, target: 'apply:northwind:backend-intern-s27', agent: 'claude', status: 'claimed', note: 'Submitting via the careers portal', topic: J, ttl: 30 },
  { ago: 4310, target: 'apply:northwind:backend-intern-s27', agent: 'claude', status: 'done', note: 'Submitted with resume v7, confirmation #NW-1172', topic: J },
  { ago: 4200, target: 'research:northwind:backend-intern-s27', agent: 'claude', status: 'found', note: 'already found by chatgpt (same link)', topic: J },
  { ago: 4100, target: 'apply:northwind:backend-intern-s27', agent: 'chatgpt', status: 'refused', note: 'blocked: already done by claude', topic: J },
  { ago: 2900, target: 'book:maple-air:yyz-sfo-2027-03-14', agent: 'claude', status: 'found', note: 'MA 755, aisle, C$412 refundable', topic: 'travel' },
  { ago: 2890, target: 'book:maple-air:yyz-sfo-2027-03-14', agent: 'claude', status: 'shortlisted', note: 'User wants to book after the visa letter arrives', topic: 'travel' },
  { ago: 1500, target: 'book:harbor-hotel:sf-2027-03-14', agent: 'chatgpt', status: 'found', note: '3 nights, 0.4 km from venue, free cancellation', topic: 'travel' },
  { ago: 300, target: 'email:hooli:sam-rivera-followup', agent: 'n8n', status: 'claimed', note: 'Scheduled follow-up email', topic: J, ttl: 30 },
  { ago: 299, target: 'email:hooli:sam-rivera-followup', agent: 'n8n', status: 'failed', note: 'Mail node: OAuth token expired', topic: J },
  { ago: 240, target: 'build:the-hub:log-many', agent: 'claude', status: 'in_progress', note: 'Batch endpoint done; tests left', topic: 'the-hub', ttl: 1440 },
  { ago: 120, target: 'build:the-hub:log-many', agent: 'claude', status: 'done', note: 'Shipped: one transaction per list', topic: 'the-hub' },
  { ago: 60, target: 'email:hooli:sam-rivera-followup', agent: 'n8n', status: 'claimed', note: 'Retrying after token refresh', topic: J, ttl: 15 },
  { ago: 59, target: 'email:hooli:sam-rivera-followup', agent: 'n8n', status: 'done', note: 'Sent follow-up to Sam Rivera', topic: J },
  { ago: 45, target: 'build:the-hub:browser-extension', agent: 'chatgpt', status: 'in_progress', note: 'Manifest and popup scaffolded; hub client next', topic: 'the-hub', ttl: 1440 },
  { ago: 12, target: 'apply:initech:data-intern-s27', agent: 'claude', status: 'claimed', note: 'Drafting the two short-answer questions', topic: J, ttl: 30 },
  { ago: 4, target: 'apply:initech:data-intern-s27', agent: 'chatgpt', status: 'refused', note: 'blocked: held by claude', topic: J },
  { ago: 2, target: 'buy:acme-audio:anc-headphones', agent: 'chatgpt', status: 'found', note: 'C$249, 30-hour battery, 2-year warranty', topic: 'purchases' },
];
const HOLDS = new Set(['claimed', 'in_progress']);
for (const e of events) {
  const at = min(e.ago);
  const expires = HOLDS.has(e.status) && e.ttl ? at + e.ttl * 60_000 : null;
  sql.push(
    `INSERT INTO actions (target, agent, source_key, status, note, created_at, claim_expires_at, url, url_key, topic) VALUES (${q(e.target)}, ${q(e.agent)}, ${q(KEY[e.agent])}, ${q(e.status)}, ${q(e.note)}, ${at}, ${expires ?? 'NULL'}, ${q(e.url)}, ${q(e.url?.replace(/^https?:\/\//, ''))}, ${q(e.topic)});`,
  );
}

// Current state per item = its last event that changed state (refused does not;
// re-finding an item keeps its stage).
const latest = new Map<string, Ev>();
for (const e of events) {
  if (e.status === 'refused') continue;
  const prev = latest.get(e.target);
  if (prev && e.status === 'found' && prev.status !== 'found') continue;
  latest.set(e.target, e);
}
for (const [target, e] of latest) {
  const at = min(e.ago);
  const expires = HOLDS.has(e.status) && e.ttl ? at + e.ttl * 60_000 : null;
  sql.push(
    `INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at, topic) VALUES (${q(target)}, ${q(e.status)}, ${q(e.agent)}, ${q(KEY[e.agent])}, ${q(randomBytes(8).toString('hex'))}, ${HOLDS.has(e.status) ? at : 'NULL'}, ${expires ?? 'NULL'}, ${at}, ${q(e.topic)});`,
  );
}

for (const [agent, ago, tool] of [['claude', 2, 'claim'], ['chatgpt', 2, 'log_many'], ['n8n', 59, 'log']] as const) {
  sql.push(`INSERT INTO agent_seen (agent, key_fp, last_seen_at, last_tool) VALUES (${q(agent)}, ${q(KEY[agent])}, ${min(ago)}, ${q(tool)});`);
}
sql.push(`UPDATE meta SET v = v + 1 WHERE k = 'rev';`);

mkdirSync(join(ROOT, '.wrangler'), { recursive: true });
const file = join(ROOT, '.wrangler', 'seed.sql');
writeFileSync(file, sql.join('\n'));
sh(`npx wrangler d1 execute the-hub ${where} --file="${file}" --yes`);
console.log(`seeded ${where.slice(2)}: ${memories.length} memories, ${events.length} events, ${latest.size} items`);
if (remote) console.log('Run POST /api/admin/reindex from the dashboard API to embed the new memories.');
