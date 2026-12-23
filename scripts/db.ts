// Database backup and rollback (D1 has no down migrations, and `d1 export`
// refuses databases with full-text search tables).
//   node scripts/db.ts backup   [--remote]          read-only; writes backups/<time>-<where>.sql
//   node scripts/db.ts rollback <NNNN> [--remote]   runs rollback/<n>_*.sql and unregisters the migration
// Default is the local database. Extra: --persist-to <dir> for a local database elsewhere, --out <dir> for the backup file.
// Restore: apply the migrations that existed at the time to an empty database, then
//   npx wrangler d1 execute the-hub --file backups/<file>.sql
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const remote = args.includes('--remote');
const persist = args.includes('--persist-to') ? ['--persist-to', args[args.indexOf('--persist-to') + 1]!] : [];
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1]! : join(ROOT, 'backups');
const where = remote ? ['--remote'] : ['--local', ...persist];

function d1(...rest: string[]): any {
  const out = execFileSync(process.execPath, [join(ROOT, 'node_modules/wrangler/bin/wrangler.js'), 'd1', ...rest], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, CI: '1' },
  });
  return JSON.parse(out.slice(out.search(/^[[{]/m)));
}
const query = (sql: string): Array<{ results: any[] }> => d1('execute', 'the-hub', ...where, '--json', '--command', sql);

const literal = (v: unknown): string => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

if (args[0] === 'backup') {
  const [tables] = query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'memories_fts%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name`);
  // events last: restoring actions and memories fills it through triggers, and the saved rows then replace that.
  const names = tables!.results.map((t) => t.name as string).sort((a, b) => Number(a === 'events') - Number(b === 'events'));
  // One call, so every table is read at (nearly) the same moment.
  const data = query(names.map((n) => `SELECT * FROM "${n}"`).join('; '));
  const lines = ['PRAGMA defer_foreign_keys = ON;', ...names.map((n) => `DELETE FROM "${n}";`)];
  names.forEach((n, i) => {
    // Restoring actions fills person_items through its trigger too.
    if (n === 'person_items' || n === 'events') lines.push(`DELETE FROM "${n}";`);
    for (const row of data[i]!.results) {
      lines.push(`INSERT INTO "${n}" (${Object.keys(row).map((c) => `"${c}"`).join(', ')}) VALUES (${Object.values(row).map(literal).join(', ')});`);
    }
  });
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${remote ? 'remote' : 'local'}.sql`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  console.log(`Wrote ${file}`);
  console.log(names.map((n, i) => `  ${n}: ${data[i]!.results.length}`).join('\n'));
  if (remote) console.log(`Time Travel bookmark: ${d1('time-travel', 'info', 'the-hub', '--json').bookmark}`);
} else if (args[0] === 'rollback' && /^\d{4}$/.test(args[1] ?? '')) {
  const file = readdirSync(join(ROOT, 'rollback')).find((f) => f.startsWith(`${args[1]}_`));
  if (!file) throw new Error(`No rollback/${args[1]}_*.sql`);
  const applied = query(`SELECT name FROM d1_migrations ORDER BY id DESC`)[0]!.results.map((r) => r.name as string);
  if (applied[0] !== file) throw new Error(`${file} is not the latest applied migration (that is ${applied[0]}). Roll back newer ones first.`);
  const dir = mkdtempSync(join(tmpdir(), 'hub-rollback-'));
  try {
    const sql = join(dir, file);
    writeFileSync(sql, `${readFileSync(join(ROOT, 'rollback', file), 'utf8')}\nDELETE FROM d1_migrations WHERE name = ${literal(file)};\n`);
    d1('execute', 'the-hub', ...where, '--json', '--yes', '--file', sql);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Rolled back ${file} (${remote ? 'remote' : 'local'}).`);
} else {
  console.error('Usage: node scripts/db.ts backup [--remote] | rollback <NNNN> [--remote]');
  process.exit(1);
}
