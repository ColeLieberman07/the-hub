// Migrations 0008, 0009 and 0010 and their rollbacks: on a database with rows in every relevant
// state, and 0009 and 0010 also on an in-memory copy of the newest file in backups/, if there is one.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ok, section, summary } from '../scripts/lib.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** All migrations before the given one. */
const files = (before: string) => readdirSync(new URL('../migrations', import.meta.url)).sort().filter((f) => f < before).map((f) => read(`migrations/${f}`)).join('\n');
const db = new DatabaseSync(':memory:');
db.exec(files('0008'));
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

// ── 0009 ────────────────────────────────────────────────────────────────────

const M9 = read('migrations/0009_team.sql');
const R9 = read('rollback/0009_team.sql');
const TABLES = ['actions', 'claims', 'memories', 'ledger', 'agents', 'agent_seen', 'entity_aliases', 'meta'];

function check0009(name: string, d: DatabaseSync): void {
  section(`Migration 0009 on ${name}`);
  const rows = (sql: string) => d.prepare(sql).all() as any[];
  const n = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
  /** Existing columns only, so before and after can be compared. */
  const cols = Object.fromEntries(TABLES.map((t) => [t, rows(`PRAGMA table_info("${t}")`).map((c) => `"${c.name}"`).join()]));
  const dataOf = () => JSON.stringify(TABLES.map((t) => rows(`SELECT ${cols[t]} FROM "${t}" ORDER BY rowid`)));
  const schemaOf = () => JSON.stringify(rows(`SELECT name, type, sql FROM sqlite_master ORDER BY name`).map((o) => [o.name, o.type, o.type === 'table' ? rows(`PRAGMA table_info("${o.name}")`) : o.sql]));
  const was = { data: dataOf(), schema: schemaOf() };
  const items = n('SELECT COUNT(*) AS n FROM claims');

  d.exec(M9);
  ok(`no existing value changes (${items} items, ${n('SELECT COUNT(*) AS n FROM actions')} events)`, dataOf() === was.data);
  ok('everything belongs to the owner', TABLES.slice(0, 4).every((t) => n(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id <> 'owner'`) === 0));
  ok('every topic starts private, nobody else is in', n('SELECT COUNT(*) AS n FROM topic_shares') === 0 && n('SELECT COUNT(*) AS n FROM users') === 1 && n('SELECT COUNT(*) AS n FROM member_agents') === 0);
  ok('person_items = claims', n('SELECT COUNT(*) AS n FROM person_items') === items && n(`SELECT COUNT(*) AS n FROM claims c JOIN person_items p ON p.target = c.target AND p.user_id = 'owner' AND p.state = c.state AND p.topic IS c.topic AND p.agent IS c.holder_agent AND p.updated_at = c.updated_at`) === items);
  ok('integrity and foreign keys', rows('PRAGMA integrity_check')[0].integrity_check === 'ok' && rows('PRAGMA foreign_key_check').length === 0);

  d.exec(R9);
  ok('rollback: schema and data exactly as before', schemaOf() === was.schema && dataOf() === was.data);

  d.exec(M9);
  ok('can be applied again', n('SELECT COUNT(*) AS n FROM person_items') === items);
  // sam finishes one thing, holds one, and marks one that the owner has already dismissed.
  d.exec(`
    INSERT INTO users (id, name, created_at) VALUES ('sam', 'Sam', 1);
    INSERT INTO member_agents (id, user_id, name, color, created_at, key_created_at) VALUES ('sam/claude', 'sam', 'claude', '#000', 1, 1);
    INSERT INTO topic_shares VALUES ('owner', 'zz-shared', 1);
    INSERT INTO agent_seen (agent, key_fp, last_seen_at, last_tool) VALUES ('sam/claude', 'f', 1, 'log');
    INSERT INTO actions (target, agent, source_key, status, note, created_at, topic, user_id) VALUES
      ('zz:sam:done', 'sam/claude', 'k', 'done', 'zz-private', 9, 'zz-topic', 'sam'), ('zz:sam:held', 'sam/claude', 'k', 'claimed', 'zz-private', 9, 'zz-topic', 'sam');
    INSERT INTO claims (target, state, holder_agent, topic, token, updated_at, user_id) VALUES
      ('zz:sam:done', 'done', 'sam/claude', 'zz-topic', 't', 9, 'sam'), ('zz:sam:held', 'claimed', 'sam/claude', 'zz-topic', 't', 9, 'sam'), ('zz:sam:found', 'found', 'sam/claude', 'zz-topic', 't', 9, 'sam');
    INSERT INTO ledger (intent_key, target, contact, contact_key, state, holder_agent, token, receipt, updated_at, user_id) VALUES
      ('zz:sam:done', 'zz:sam:done', 'zz-private@x.test', 'zz-key#', 'done', 'sam/claude', 't', 'zz-private', 9, 'sam');
    INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, user_id) VALUES ('m_zz', 'zz-private', 'zz-topic', 'preference', 'sam/claude', 'k', 1, 'sam');
  `);
  const taken = rows(`SELECT target, state, topic, holder_agent, updated_at FROM claims WHERE state = 'dismissed' AND user_id = 'owner' LIMIT 1`)[0];
  if (taken) d.prepare(`UPDATE claims SET state = 'released', topic = 'zz-topic', holder_agent = 'sam/claude', user_id = 'sam', updated_at = 9 WHERE target = ?`).run(taken.target);
  d.exec(R9);
  ok('rollback with a teammate: schema exactly as before', schemaOf() === was.schema);
  const left = dataOf();
  ok('…none of their notes, topics, facts, receipts or addresses left', !/zz-(private|topic)/.test(left));
  ok('…what they finished or hold stays blocked', rows(`SELECT state FROM claims WHERE target LIKE 'zz:sam:%' ORDER BY state`).map((r) => r.state).join() === 'claimed,done' && n(`SELECT COUNT(*) AS n FROM ledger WHERE contact_key = 'zz-key#' AND state = 'done'`) === 1);
  if (taken) ok('…the owner’s view of an item they touched is back', JSON.stringify(rows(`SELECT target, state, topic, holder_agent, updated_at FROM claims WHERE target = '${taken.target.replaceAll("'", "''")}'`)[0]) === JSON.stringify(taken));
  d.exec(`DELETE FROM claims WHERE target LIKE 'zz:sam:%'; DELETE FROM ledger WHERE target LIKE 'zz:sam:%';`);
  ok('…and nothing else of the owner’s changed', JSON.stringify(TABLES.filter((t) => t !== 'claims').map((t) => rows(`SELECT ${cols[t]} FROM "${t}" ORDER BY rowid`))) === JSON.stringify(TABLES.map((t, i) => [t, JSON.parse(was.data)[i]] as const).filter(([t]) => t !== 'claims').map(([, r]) => r)) && n('SELECT COUNT(*) AS n FROM claims') === items);
}

check0009('rows in every state', db);

// ── 0010 ────────────────────────────────────────────────────────────────────

const M10 = read('migrations/0010_events.sql');
const R10 = read('rollback/0010_events.sql');

/** On a database at 0009: apply, check, roll back, reapply. */
function check0010(name: string, d: DatabaseSync): void {
  section(`Migration 0010 on ${name}`);
  const rows = (sql: string) => d.prepare(sql).all() as any[];
  const n = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
  const core = ['actions', 'claims', 'memories', 'ledger', 'agents', 'users', 'person_items', 'topic_shares', 'meta'];
  const dataOf = () => JSON.stringify(core.map((t) => rows(`SELECT * FROM "${t}" ORDER BY rowid`)));
  const schemaOf = () => JSON.stringify(rows(`SELECT name, type, sql FROM sqlite_master ORDER BY name`));
  const expected = () => n('SELECT COUNT(*) AS n FROM actions') + n('SELECT COUNT(*) AS n FROM memories') + n('SELECT COUNT(*) AS n FROM memories WHERE forgotten_at IS NOT NULL');
  const events = () => n('SELECT COUNT(*) AS n FROM events');
  const snapshot = () => JSON.stringify(rows('SELECT kind, at, person, agent, subject, topic, outcome, payload, source, source_id FROM events ORDER BY source, source_id, outcome'));
  const was = { data: dataOf(), schema: schemaOf() };

  d.exec(M10);
  ok(`one event per action, fact and forget (${events()} events)`, events() === expected());
  ok('no existing row changes', dataOf() === was.data);
  ok('ids follow time', n('SELECT COUNT(*) AS n FROM events a JOIN events b ON b.id = a.id + 1 AND b.at < a.at') === 0);
  ok('integrity', rows('PRAGMA integrity_check')[0].integrity_check === 'ok');
  const first = snapshot();

  d.exec(R10);
  ok('rollback: schema and data exactly as before', schemaOf() === was.schema && dataOf() === was.data);
  d.exec(M10);
  ok('reapplied: the same events again', events() === expected() && snapshot() === first);
  d.exec(R10);
}

{
  // Rows with no agent to copy: a forgotten fact that doesn't say who forgot it, and blank agent names.
  const d = new DatabaseSync(':memory:');
  d.exec(files('0010'));
  const rows = (sql: string) => d.prepare(sql).all() as any[];
  d.exec(`
    INSERT INTO actions (target, agent, source_key, status, note, created_at) VALUES ('a:b:blank', '', 'k', 'done', 'n', 5), ('a:b:c', 'claude', 'k', 'found', NULL, 2);
    INSERT INTO claims (target, state, holder_agent, token, updated_at) VALUES ('a:b:blank', 'done', NULL, 't', 5);
    INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, active, forgotten_at, forgotten_by) VALUES
      ('m_null', 'nobody forgot this', 't', 'fact', '', 'k', 1, 0, 7, NULL),
      ('m_empty', 'blank forgetter', 't', 'fact', 'claude', 'k', 3, 0, 8, ''),
      ('m_colon', 'no agent before the colon', 't', 'fact', 'claude', 'k', 4, 0, 9, ':ab12'),
      ('m_live', 'still here', 't', 'fact', 'claude', 'k', 6, 1, NULL, NULL);
  `);
  section('Migration 0010 with missing agents');
  let error = '';
  try {
    d.exec(M10);
  } catch (e) {
    error = String(e);
  }
  ok('the backfill accepts them', error === '', error);
  const agents = (subject: string) => rows(`SELECT outcome, agent FROM events WHERE subject = '${subject}' ORDER BY outcome`).map((r) => `${r.outcome}:${r.agent}`).join();
  ok('agent is "unknown" where there is none', agents('a:b:blank') === 'done:unknown' && agents('m_null') === 'forgotten:unknown,stored:unknown' && agents('m_empty') === 'forgotten:unknown,stored:claude' && agents('m_colon') === 'forgotten:unknown,stored:claude', rows('SELECT subject, outcome, agent FROM events'));

  // The same through the triggers: none of these writes may be blocked.
  d.exec(`
    INSERT INTO actions (target, agent, source_key, status, created_at) VALUES ('a:b:later', '', 'k', 'done', 20);
    UPDATE memories SET active = 0, forgotten_at = 21 WHERE id = 'm_live';
    INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at) VALUES ('m_new', 'f', 't', 'fact', '', 'k', 22);
  `);
  ok('…and in the triggers', agents('a:b:later') === 'done:unknown' && agents('m_live') === 'forgotten:unknown,stored:claude' && agents('m_new') === 'stored:unknown', rows('SELECT subject, outcome, agent FROM events'));
  d.exec(`DELETE FROM actions WHERE target = 'a:b:later'; DELETE FROM memories WHERE id = 'm_new';`);
  ok('deleting a row deletes its events', agents('a:b:later') === '' && agents('m_new') === '');
}

{
  const d = new DatabaseSync(':memory:');
  d.exec(files('0010'));
  d.exec(`
    INSERT INTO users (id, name, created_at) VALUES ('sam', 'Sam', 1);
    INSERT INTO actions (target, agent, source_key, status, note, created_at, topic, user_id) VALUES ('a:b:c', 'claude', 'k', 'found', 'n', 9, 't', 'owner'), ('a:b:d', 'sam/claude', 'k', 'done', NULL, 4, NULL, 'sam');
    INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, active, forgotten_at, forgotten_by) VALUES ('m_1', 'f', 't', 'fact', 'claude', 'claude:ab', 2, 0, 11, 'chatgpt:cd');
  `);
  check0010('a team database', d);
}

// ── 0011 ────────────────────────────────────────────────────────────────────

{
  section('Migration 0011');
  const d = new DatabaseSync(':memory:');
  d.exec(files('0011'));
  d.exec(`
    INSERT INTO actions (target, agent, source_key, status, note, created_at) VALUES ('email:a:b', 'claude', 'k', 'done', 'n', 5);
    INSERT INTO team_settings VALUES ('summary', '{}', 1, 'owner');
  `);
  const rows = (sql: string) => d.prepare(sql).all() as any[];
  const schemaOf = () => JSON.stringify(rows(`SELECT name, type, sql FROM sqlite_master ORDER BY name`));
  const dataOf = () => JSON.stringify(['actions', 'claims', 'memories', 'ledger', 'events', 'team_settings', 'meta'].map((t) => rows(`SELECT * FROM "${t}" ORDER BY rowid`)));
  const was = { schema: schemaOf(), data: dataOf() };
  const M11 = read('migrations/0011_connectors.sql');
  const R11 = read('rollback/0011_connectors.sql');
  d.exec(M11);
  ok('no existing row changes', dataOf() === was.data);
  ok('three empty tables', ['connector_contacts', 'connector_writes', 'connector_state'].every((t) => rows(`SELECT * FROM ${t}`).length === 0));
  d.exec(`
    INSERT INTO connector_contacts (connector, contact, updated_at) VALUES ('salesforce', 'a@x.test', 1);
    INSERT INTO team_settings VALUES ('connector.salesforce', 'true', 1, 'owner'), ('connector.salesforce.write', 'true', 1, 'owner');
  `);
  d.exec(R11);
  ok('rollback: schema and data exactly as before, switches gone', schemaOf() === was.schema && dataOf() === was.data);
  d.exec(M11);
  ok('can be applied again', rows('SELECT * FROM connector_writes').length === 0);
  ok('integrity', rows('PRAGMA integrity_check')[0].integrity_check === 'ok');
}

const backups = new URL('../backups/', import.meta.url);
const newest = existsSync(backups) ? readdirSync(backups).filter((f) => f.endsWith('.sql')).sort().at(-1) : undefined;
if (newest) {
  const sql = readFileSync(new URL(newest, backups), 'utf8');
  const copy = new DatabaseSync(':memory:');
  // Same schema as when the backup was made; later migrations then run on its data.
  const has = (t: string) => sql.includes(`DELETE FROM "${t}"`);
  if (has('person_items')) {
    copy.exec(files('0010'));
    if (has('events')) copy.exec(M10);
    copy.exec(`BEGIN;\n${sql}\nCOMMIT;`);
    if (has('events')) copy.exec(R10);
    check0010(`a copy of backups/${newest}`, copy);
  } else {
    copy.exec(files('0008'));
    if (has('ledger')) copy.exec(read('migrations/0008_ledger.sql'));
    copy.exec(`BEGIN;\n${sql}\nCOMMIT;`);
    if (!has('ledger')) copy.exec(read('migrations/0008_ledger.sql'));
    check0009(`a copy of backups/${newest}`, copy);
    copy.exec(M9);
    check0010(`a copy of backups/${newest}`, copy);
  }
} else console.log('(no backup to test on)');

process.exit(summary());
