/**
 * Which optional migrations the database has. The Worker runs before and after each
 * one, so this is read with every request. Each migration creates the named trigger
 * last: it stands for the whole migration.
 */
export interface Schema {
  /** 0009: people, per-topic sharing. */
  team: boolean;
  /** 0010: the event envelope and settings. */
  events: boolean;
}

const has = (trigger: string) => `EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = '${trigger}')`;
/** SQL expression to select alongside another lookup; decode with readFlags. */
export const SCHEMA_FLAGS = `(${has('actions_person_ai')} + 2 * ${has('events_memories_ad')})`;
export const readFlags = (flags: number | null | undefined): Schema => ({ team: ((flags ?? 0) & 1) === 1, events: ((flags ?? 0) & 2) === 2 });

export async function readSchema(db: D1Database): Promise<Schema> {
  return readFlags(await db.prepare(`SELECT ${SCHEMA_FLAGS} AS flags`).first<number>('flags'));
}
