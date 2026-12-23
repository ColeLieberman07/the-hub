/**
 * Which optional migrations the database has. The Worker runs before and after each
 * one, so this is read with every request. Each migration creates the named trigger or index
 * last: it stands for the whole migration.
 */
export interface Schema {
  /** 0009: people, per-topic sharing. */
  team: boolean;
  /** 0010: the event envelope and settings. */
  events: boolean;
  /** 0011: CRM connectors (approvals, write queue). */
  crm: boolean;
}

const has = (name: string, type = 'trigger') => `EXISTS (SELECT 1 FROM sqlite_master WHERE type = '${type}' AND name = '${name}')`;
/** SQL expression to select alongside another lookup; decode with readFlags. */
export const SCHEMA_FLAGS = `(${has('actions_person_ai')} + 2 * ${has('events_memories_ad')} + 4 * ${has('idx_connector_writes_due', 'index')})`;
export const readFlags = (flags: number | null | undefined): Schema => {
  const f = flags ?? 0;
  // Connector switches live in 0010's settings table, so 0011 counts only on top of it.
  return { team: (f & 1) === 1, events: (f & 2) === 2, crm: (f & 6) === 6 };
};

export async function readSchema(db: D1Database): Promise<Schema> {
  return readFlags(await db.prepare(`SELECT ${SCHEMA_FLAGS} AS flags`).first<number>('flags'));
}
