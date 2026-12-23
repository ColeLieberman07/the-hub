// npm test [-- --ai] [suite ...]: suites run side by side (at most MAX_SERVERS hubs at once), each against its own
// `wrangler dev` with its own empty database and freshly generated keys.
// Never touches the live hub, .dev.vars or .wrangler/state. --ai uses the real
// wrangler.jsonc, so Workers AI answers and the production rate limits apply.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER = join(ROOT, 'node_modules/wrangler/bin/wrangler.js');
const AI = process.argv.includes('--ai');
const CONFIG = join(ROOT, AI ? 'wrangler.jsonc' : 'test/wrangler.jsonc');
/** Each hub is a wrangler + workerd pair of a few hundred MB. */
const MAX_SERVERS = 6;
/** The last commit before migration 0009: what is live until the new version is deployed. */
const PREVIOUS = '2c42e9a';

interface Suite {
  script: string;
  server?: false;
  /** This Worker on a database without the later migrations (undone with their rollbacks): '0008', '0009' or '0010'. */
  schema?: '0008' | '0009' | '0010';
  /** The previous Worker version, with its own copy of the script, on the new schema. */
  worker?: 'previous';
  /** Stand-in for Workers AI and Vectorize (see worker.ts). */
  vectors?: true;
  /** Register the test-only tool, connector, export format and summary section (seams.ts). */
  seams?: true;
  /** Made-up Salesforce secrets and the in-memory Salesforce behind them (fake-salesforce.ts). */
  salesforce?: true;
}
const SUITES: Record<string, Suite> = {
  verify: { script: 'scripts/verify.ts' },
  ledger: { script: 'test/ledger.ts' },
  parallel: { script: 'test/parallel.ts' },
  race: { script: 'scripts/race.ts' },
  team: { script: 'test/team.ts', vectors: true },
  'team-race': { script: 'test/team-race.ts' },
  invites: { script: 'test/invites.ts' },
  audit: { script: 'test/audit.ts' },
  seams: { script: 'test/seams-test.ts', seams: true },
  trigger: { script: 'test/trigger.ts' },
  'no-connector': { script: 'test/no-connector.ts' },
  salesforce: { script: 'test/salesforce.ts', salesforce: true },
  compat: { script: 'test/compat.ts' },
  'verify-0008': { script: 'scripts/verify.ts', schema: '0008' },
  'ledger-0008': { script: 'test/ledger.ts', schema: '0008' },
  'parallel-0008': { script: 'test/parallel.ts', schema: '0008' },
  'race-0008': { script: 'scripts/race.ts', schema: '0008' },
  'verify-0009': { script: 'scripts/verify.ts', schema: '0009' },
  'team-0009': { script: 'test/team.ts', schema: '0009', vectors: true },
  'verify-0010': { script: 'scripts/verify.ts', schema: '0010' },
  'no-connector-0010': { script: 'test/no-connector.ts', schema: '0010' },
  'verify-previous': { script: 'scripts/verify.ts', worker: 'previous' },
  'ledger-previous': { script: 'test/ledger.ts', worker: 'previous' },
  'parallel-previous': { script: 'test/parallel.ts', worker: 'previous' },
  ui: { script: 'test/ui.ts', server: false },
  visibility: { script: 'test/visibility.ts', server: false },
  'smoke-script': { script: 'test/smoke-script.ts', server: false },
  migrations: { script: 'test/migrations.ts', server: false },
  backup: { script: 'test/backup.ts', server: false },
};
const named = process.argv.slice(2).filter((a) => a !== '--ai');
// --ai uses real, rate-limited services: only the suite written for it, unless named.
const picked = named.length ? named : AI ? ['verify'] : Object.keys(SUITES);
for (const s of picked) if (!SUITES[s]) throw new Error(`No suite "${s}". Suites: ${Object.keys(SUITES).join(', ')}`);

const SF_VARS = ['FAKE_SF:1', 'SF_LOGIN_URL:https://hub-test.my.salesforce.com', 'SF_CLIENT_ID:test-client-id', 'SF_CLIENT_SECRET:test-sf-secret-not-real', 'SF_ORG_ID:00Dxx0000001gEREAY'];
/** Must never reach a log: the client secret, a token, and what Salesforce answered. */
const SF_LEAK = /test-sf-secret-not-real|fake-access-token|secret-echo/;

const work = mkdtempSync(join(tmpdir(), 'hub-test-'));
const servers: ChildProcess[] = [];
const secret = () => randomBytes(32).toString('base64url');
const keys = { HUB_KEY_CLAUDE: secret(), HUB_KEY_CHATGPT: secret(), HUB_KEY_N8N: secret(), DASHBOARD_KEY: secret() };
const keysFile = join(work, 'keys.json');
const envFile = join(work, 'test.env');
writeFileSync(keysFile, JSON.stringify(keys));
writeFileSync(envFile, Object.entries({ ...keys, TOKEN_KEY: randomBytes(32).toString('base64') }).map(([k, v]) => `${k}=${v}`).join('\n'));

function stop(p: ChildProcess): void {
  if (!p.pid || p.exitCode !== null) return;
  try {
    // wrangler's workerd child outlives a plain kill on Windows.
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else p.kill('SIGTERM');
  } catch {
    /* already gone */
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** The previous version's files, sharing this checkout's node_modules and built dashboard. */
const oldRoot = join(work, 'previous');
function checkoutPrevious(): void {
  mkdirSync(oldRoot);
  const tar = join(work, 'previous.tar');
  execFileSync('git', ['archive', '-o', tar, PREVIOUS, 'src', 'test', 'scripts', 'package.json', 'tsconfig.json'], { cwd: ROOT });
  execFileSync('tar', ['-xf', 'previous.tar', '-C', 'previous'], { cwd: work });
  symlinkSync(join(ROOT, 'node_modules'), join(oldRoot, 'node_modules'), 'junction');
  cpSync(join(ROOT, 'dist/web'), join(oldRoot, 'dist/web'), { recursive: true });
}

/** Undo every migration after `schema` in a copied database, newest first, with the real rollback files. */
function rollBackTo(state: string, schema: '0008' | '0009' | '0010'): void {
  const db = openDb(state);
  for (const file of ['0011_connectors.sql', '0010_events.sql', '0009_team.sql']) if (file.slice(0, 4) > schema) db.exec(readFileSync(join(ROOT, 'rollback', file), 'utf8'));
  db.close();
}

async function startServer(state: string, suite: Suite): Promise<{ url: string; p: ChildProcess; log: () => string }> {
  const root = suite.worker === 'previous' ? oldRoot : ROOT;
  const config = suite.worker === 'previous' ? join(oldRoot, 'test/wrangler.jsonc') : CONFIG;
  const [port, inspector] = [await freePort(), await freePort()];
  const p = spawn(process.execPath, [WRANGLER, 'dev', '-c', config, ...(AI ? [] : ['--local']), ...(suite.vectors && !AI ? ['--var', 'FAKE_VECTORS:1'] : []), ...(suite.seams ? ['--var', 'SEAMS:1'] : []), ...(suite.salesforce ? SF_VARS.flatMap((v) => ['--var', v]) : []), '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector), '--persist-to', state, '--env-file', envFile, '--show-interactive-dev-session=false'], { cwd: root });
  servers.push(p);
  let log = '';
  p.stdout!.on('data', (d) => (log += d));
  p.stderr!.on('data', (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (p.exitCode !== null) break;
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return { url, p, log: () => log.replace(/^.*env\.SF_.*$/gm, '') };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
}

function runScript(name: string, url: string | null, state: string): Promise<{ name: string; code: number; out: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const env = { ...process.env, HUB_KEYS_FILE: keysFile, HUB_STATE: state, ...(AI ? {} : { HUB_NO_AI: '1' }), ...(url ? { HUB_URL: url } : {}) };
    const p = spawn(process.execPath, [SUITES[name]!.script], { cwd: SUITES[name]!.worker === 'previous' ? oldRoot : ROOT, env });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ name, code: code ?? 1, out, ms: Date.now() - t0 }));
  });
}

let code = 0;
try {
  mkdirSync(join(ROOT, 'dist/web'), { recursive: true });
  if (!existsSync(join(ROOT, 'dist/web/index.html'))) throw new Error('Run npm run build:web first.');
  const template = join(work, 'template');
  execFileSync(process.execPath, [WRANGLER, 'd1', 'migrations', 'apply', AI ? 'the-hub' : 'the-hub-test', '--local', '-c', CONFIG, '--persist-to', template], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, CI: '1' } });
  if (picked.some((n) => SUITES[n]!.worker === 'previous')) checkoutPrevious();
  const results: Awaited<ReturnType<typeof runScript>>[] = [];
  const queue = [...picked];
  await Promise.all(
    Array.from({ length: MAX_SERVERS }, async () => {
      for (let name = queue.shift(); name; name = queue.shift()) {
        const suite = SUITES[name]!;
        const state = join(work, name);
        cpSync(template, state, { recursive: true });
        if (suite.schema) rollBackTo(state, suite.schema);
        const server = suite.server === false ? null : await startServer(state, suite);
        const result = await runScript(name, server?.url ?? null, state);
        if (suite.salesforce && SF_LEAK.test(server!.log())) {
          result.code = 1;
          result.out += '\n✗ a Salesforce secret or answer reached the Worker log';
        }
        results.push(result);
        if (server) stop(server.p);
      }
    }),
  );
  results.sort((a, b) => picked.indexOf(a.name) - picked.indexOf(b.name));
  for (const r of results) console.log(`\n════ ${r.name} (${(r.ms / 1000).toFixed(1)} s) ════\n${r.out.trimEnd()}`);
  console.log('\n════ summary ════');
  for (const r of results) console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.name.padEnd(18)} ${r.out.match(/\d+ passed, \d+ failed/)?.[0] ?? 'crashed'}`);
  code = results.some((r) => r.code !== 0) ? 1 : 0;
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  servers.forEach(stop);
  await new Promise((r) => setTimeout(r, 500));
  try {
    // Unlink first: removing the folder must never reach into the real node_modules.
    if (existsSync(join(oldRoot, 'node_modules'))) unlinkSync(join(oldRoot, 'node_modules'));
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.warn(`Could not remove ${work}`);
  }
}
process.exit(code);
