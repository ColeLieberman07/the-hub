import type { HubContext } from '../env';
import { recordEvent } from './events';

/** Hub-wide options in team_settings (migration 0010), one JSON value per key. */
export async function getSetting(ctx: HubContext, key: string): Promise<unknown> {
  if (!ctx.events) return null;
  const value = await ctx.env.DB.prepare(`SELECT value FROM team_settings WHERE key = ?1`).bind(key).first<string>('value');
  return value === null ? null : (JSON.parse(value) as unknown);
}

export async function putSetting(ctx: HubContext, key: string, value: unknown): Promise<void> {
  await ctx.env.DB.prepare(
    `INSERT INTO team_settings (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(key, JSON.stringify(value), ctx.now, ctx.caller.user)
    .run();
  await recordEvent(ctx, { kind: 'settings', outcome: 'changed', subject: key, payload: { value } });
}
