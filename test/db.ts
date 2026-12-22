// Direct access to a suite's throwaway database, for what the API can't do:
// make a hold expire, or write like a Worker version that has no ledger.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(state = process.env.HUB_STATE!): DatabaseSync {
  const dir = join(state, 'v3/d1/miniflare-D1DatabaseObject');
  const file = readdirSync(dir).find((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
  if (!file) throw new Error(`no database in ${dir}`);
  const db = new DatabaseSync(join(dir, file));
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}
