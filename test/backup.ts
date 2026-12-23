// The real commands on a throwaway local D1: migrate, back up, restore, roll back, migrate again.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, section, summary } from '../scripts/lib.ts';
import { openDb } from './db.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const state = join(process.env.HUB_STATE!, 'cli');
const out = join(state, 'out');
const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, CI: '1' } });
const wrangler = (...args: string[]) => run(join(ROOT, 'node_modules/wrangler/bin/wrangler.js'), 'd1', ...args, '--local', '--persist-to', state);
const tool = (...args: string[]) => run('scripts/db.ts', ...args, '--persist-to', state);
function read<T>(f: (all: (sql: string) => any[]) => T): T {
  const db = openDb(state);
  try {
    return f((sql) => db.prepare(sql).all());
  } finally {
    db.close();
  }
}
const TABLES = ['users', 'invites', 'member_agents', 'topic_shares', 'person_items', 'actions', 'claims', 'ledger', 'memories', 'events', 'team_settings', 'connector_contacts', 'connector_writes', 'connector_state'];
const dump = () => read((all) => JSON.stringify(TABLES.map((t) => all(`SELECT * FROM "${t}" ORDER BY 1, 2`))));

section('Backup and restore with teammates');
wrangler('migrations', 'apply', 'the-hub');
{
  const db = openDb(state);
  db.exec(`
    INSERT INTO users (id, name, created_at) VALUES ('sam', 'Sam O''Neil', 1);
    INSERT INTO invites (id, token_hash, created_at, expires_at) VALUES ('i_1', 'h', 1, 2);
    INSERT INTO member_agents (id, user_id, name, color, created_at, key_created_at) VALUES ('sam/claude', 'sam', 'claude', '#000', 1, 1);
    INSERT INTO topic_shares VALUES ('sam', 'trips', 5);
    INSERT INTO actions (target, agent, source_key, status, created_at, topic, user_id) VALUES
      ('a:b:c', 'claude', 'k', 'found', 1, 'x', 'owner'), ('a:b:c', 'sam/claude', 'k', 'done', 2, 'trips', 'sam'), ('a:b:d', 'claude', 'k', 'dismissed', 3, NULL, 'owner');
    INSERT INTO claims (target, state, holder_agent, topic, token, updated_at, user_id) VALUES ('a:b:c', 'done', 'sam/claude', 'trips', 't', 2, 'sam');
    INSERT INTO ledger (intent_key, target, state, holder_agent, token, updated_at, user_id) VALUES ('a:b:c', 'a:b:c', 'done', 'sam/claude', 't', 2, 'sam');
    INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, user_id) VALUES ('m_1', 'Line one' || char(10) || 'it''s two', 'trips', 'fact', 'sam/claude', 'k', 1, 'sam');
    UPDATE person_items SET updated_at = 77 WHERE target = 'a:b:d';
    INSERT INTO events (kind, at, person, agent, subject, outcome) VALUES ('team', 6, 'sam', 'dashboard', 'sam', 'joined');
    INSERT INTO team_settings VALUES ('summary', '{"week_start":1}', 1, 'owner');
    INSERT INTO connector_contacts (connector, contact, approved_at, updated_at) VALUES ('salesforce', 'a@x.test', 1, 1);
    INSERT INTO connector_writes (connector, ref, target, contact, person, agent, receipt, done_at, status, updated_at) VALUES ('salesforce', 'hw_1', 'email:b:c', 'a@x.test', 'owner', 'claude', 'r', 1, 'approval', 1);
    INSERT INTO connector_state (connector, failures) VALUES ('salesforce', 1);
  `);
  db.close();
}
const before = dump();
tool('backup', '--out', out);
const file = join(out, readdirSync(out)[0]!);
ok('every team table is in the file', TABLES.every((t) => readFileSync(file, 'utf8').includes(`DELETE FROM "${t}"`)));
{
  const db = openDb(state);
  db.exec(`DELETE FROM claims; UPDATE memories SET fact = 'broken'; INSERT INTO actions (target, agent, source_key, status, created_at) VALUES ('later:x:y', 'claude', 'k', 'done', 9)`);
  db.close();
}
wrangler('execute', 'the-hub', '--yes', '--file', file);
ok('restoring it brings back exactly the same rows, person_items included', dump() === before);

section('Rollback command');
const applied = () => read((all) => all(`SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1`)[0].name as string);
let refused = '';
try {
  tool('rollback', '0009');
} catch (e) {
  refused = String((e as { stderr?: string }).stderr ?? e);
}
ok('0009 cannot be rolled back over 0010', refused.includes('Roll back newer ones first'), refused.slice(0, 300));
tool('rollback', '0011');
ok('0011 is undone and unregistered', applied() === '0010_events.sql' && read((all) => all(`SELECT 1 FROM sqlite_master WHERE name LIKE 'connector%'`).length) === 0);
tool('rollback', '0010');
ok('0010 is undone and unregistered', applied() === '0009_team.sql' && read((all) => all(`SELECT 1 FROM sqlite_master WHERE name IN ('events', 'team_settings', 'events_actions_ai')`).length) === 0);
tool('rollback', '0009');
ok('0009 is undone and unregistered', applied() === '0008_ledger.sql' && read((all) => all(`SELECT 1 FROM sqlite_master WHERE name IN ('users', 'person_items', 'actions_person_ai')`).length) === 0);
ok('the owner’s events are still there, the teammate’s are not', read((all) => all(`SELECT agent FROM actions`).map((r) => r.agent).join()) === 'claude,claude');
wrangler('migrations', 'apply', 'the-hub');
ok('and all can be applied again', applied() === '0011_connectors.sql' && read((all) => all(`SELECT COUNT(*) AS n FROM events`)[0].n as number) === 2);

process.exit(summary());
