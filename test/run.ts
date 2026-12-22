// npm test [-- --ai] [suite ...]: every suite runs at the same time, each against its own
// `wrangler dev` with its own empty database and freshly generated keys.
// Never touches the live hub, .dev.vars or .wrangler/state. --ai uses the real
// wrangler.jsonc, so Workers AI answers and the production rate limits apply.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER = join(ROOT, 'node_modules/wrangler/bin/wrangler.js');
const AI = process.argv.includes('--ai');
const CONFIG = join(ROOT, AI ? 'wrangler.jsonc' : 'test/wrangler.jsonc');
/** name → [script, needs a server] */
const SUITES: Record<string, [string, boolean]> = {
  verify: ['scripts/verify.ts', true],
  race: ['scripts/race.ts', true],
  parallel: ['test/parallel.ts', true],
  ledger: ['test/ledger.ts', true],
  migrations: ['test/migrations.ts', false],
};
const named = process.argv.slice(2).filter((a) => a !== '--ai');
const picked = named.length ? named : Object.keys(SUITES);
for (const s of picked) if (!SUITES[s]) throw new Error(`No suite "${s}". Suites: ${Object.keys(SUITES).join(', ')}`);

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

async function startServer(state: string): Promise<string> {
  const [port, inspector] = [await freePort(), await freePort()];
  const p = spawn(process.execPath, [WRANGLER, 'dev', '-c', CONFIG, ...(AI ? [] : ['--local']), '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector), '--persist-to', state, '--env-file', envFile, '--show-interactive-dev-session=false'], { cwd: ROOT });
  servers.push(p);
  let log = '';
  p.stdout!.on('data', (d) => (log += d));
  p.stderr!.on('data', (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    if (p.exitCode !== null) break;
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return url;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`);
}

function runSuite(name: string, url: string | null, state: string): Promise<{ name: string; code: number; out: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const env = { ...process.env, HUB_KEYS_FILE: keysFile, HUB_STATE: state, ...(AI ? {} : { HUB_NO_AI: '1' }), ...(url ? { HUB_URL: url } : {}) };
    const p = spawn(process.execPath, [SUITES[name]![0]], { cwd: ROOT, env });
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
  const results = await Promise.all(
    picked.map(async (name) => {
      const state = join(work, name);
      cpSync(template, state, { recursive: true });
      return runSuite(name, SUITES[name]![1] ? await startServer(state) : null, state);
    }),
  );
  for (const r of results) console.log(`\n════ ${r.name} (${(r.ms / 1000).toFixed(1)} s) ════\n${r.out.trimEnd()}`);
  console.log('\n════ summary ════');
  for (const r of results) console.log(`${r.code === 0 ? 'PASS' : 'FAIL'}  ${r.name.padEnd(11)} ${r.out.match(/\d+ passed, \d+ failed/)?.[0] ?? 'crashed'}`);
  code = results.some((r) => r.code !== 0) ? 1 : 0;
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  servers.forEach(stop);
  await new Promise((r) => setTimeout(r, 500));
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.warn(`Could not remove ${work}`);
  }
}
process.exit(code);
