// Migration 0008 and its rollback, on a database with rows in every relevant state.
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ok, section, summary } from '../scripts/lib.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const db = new DatabaseSync(':memory:');
for (const f of readdirSync(new URL('../migrations', import.meta.url)).sort()) if (f < '0008') db.exec(read(`migrations/${f}`));
const all = (sql: string) => db.prepare(sql).all() as any[];
const schema = () => JSON.stringify(all(`SELECT name, type FROM sqlite_master ORDER BY name`).map((o) => [o, o.type === 'table' ? all(`PRAGMA table_info("${o.name}")`) : 0]));
const data = () => JSON.stringify(['actions', 'claims', 'memories', 'agents', 'entity_aliases', 'meta'].map((t) => all(`SELECT * FROM ${t}`)));

['claimed', 'found', 'shortlisted', 'in_progress', 'done', 'failed', 'dismissed', 'released', 'reopened'].forEach((s, i) => {
  db.prepare(`INSERT INTO claims (target, state, holder_agent, holder_key, token, claimed_at, expires_at, updated_at) VALUES (?, ?, 'claude', 'k', ?, 1, 2, 3)`).run(`apply:x:${s}`, s, `t${i}`);
  db.prepare(`INSERT INTO actions (target, agent, source_key, status, note, created_at, url_key) VALUES (?, 'claude', 'k', ?, 'n', 1, 'example.test/same')`).run(`apply:x:${s}`, s);
});
db.exec(`INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at) VALUES ('m_1', 'a fact', 't', 'fact', 'claude', 'k', 1)`);
const before = { schema: schema(), data: data() };

section('Migration 0008');
db.exec(read('migrations/0008_ledger.sql'));
ok('done, claimed and in_progress items get a ledger row; nothing else', all(`SELECT intent_key FROM ledger ORDER BY intent_key`).map((r) => r.intent_key).join() === 'apply:x:claimed,apply:x:done,apply:x:in_progress');
ok('claims unchanged', JSON.stringify(all('SELECT * FROM claims')) === JSON.stringify(JSON.parse(before.data)[1]));
const row = `INSERT INTO ledger (intent_key, target, contact_key, state, token, updated_at) VALUES`;
const fails = (sql: string) => {
  try {
    db.exec(sql);
    return false;
  } catch (e) {
    return String(e).includes('UNIQUE');
  }
};
ok('schema rejects a second row for the same intent', fails(`${row} ('apply:x:done', 'apply:x:done', NULL, 'done', 't', 1)`));
db.exec(`${row} ('email:a:one', 'email:a:one', 'j@x.test#', 'done', 't', 1)`);
ok('schema rejects a second active row for the same contact', fails(`${row} ('email:a:two', 'email:a:two', 'j@x.test#', 'in_progress', 't', 1)`));

section('Rollback 0008');
db.exec(read('rollback/0008_ledger.sql'));
ok('schema is exactly what it was', schema() === before.schema);
ok('data is exactly what it was', data() === before.data);
db.exec(read('migrations/0008_ledger.sql'));
ok('can be applied again', all('SELECT 1 FROM ledger').length === 3);

process.exit(summary());
