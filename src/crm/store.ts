/** Settings and circuit breaker of a CRM connector (tables of migration 0011). */
import type { Env, HubContext } from '../env';
import type { CrmUsage } from './types';

export interface CrmSettings {
  enabled: boolean;
  /** Off: lookups only. */
  write: boolean;
  /** Activity this recent makes a claim warn. */
  recentDays: number;
}

export const DEFAULT_RECENT_DAYS = 14;

export async function crmSettings(env: Env, name: string): Promise<CrmSettings> {
  const key = `connector.${name}`;
  const { results } = await env.DB.prepare(`SELECT key, value FROM team_settings WHERE key IN (?1, ?2, ?3)`)
    .bind(key, `${key}.write`, `${key}.recent_days`)
    .all<{ key: string; value: string }>();
  const values = new Map(results.map((r) => [r.key, JSON.parse(r.value) as unknown]));
  const days = values.get(`${key}.recent_days`);
  return { enabled: values.get(key) === true, write: values.get(`${key}.write`) === true, recentDays: typeof days === 'number' ? days : DEFAULT_RECENT_DAYS };
}

/** Failures in a row that pause all calls, and for how long. */
export const BREAKER_FAILURES = 3;
export const BREAKER_PAUSE_MS = 5 * 60_000;
/** Share of the CRM's daily API allowance at which the hub stops asking, so others keep the rest. */
export const LOOKUP_USAGE_LIMIT = 0.8;
export const WRITE_USAGE_LIMIT = 0.9;
/** An older usage figure is ignored: the allowance rolls over and only a call can refresh it. */
export const USAGE_MAX_AGE_MS = 60 * 60_000;

export interface CrmState {
  failures: number;
  open_until: number;
  api_used: number | null;
  api_max: number | null;
  api_at: number;
}

export async function crmState(env: Env, name: string): Promise<CrmState> {
  const row = await env.DB.prepare(`SELECT failures, open_until, api_used, api_max, api_at FROM connector_state WHERE connector = ?1`).bind(name).first<CrmState>();
  return row ?? { failures: 0, open_until: 0, api_used: null, api_max: null, api_at: 0 };
}

/** May the CRM be called now? Only ever skips a call; it never stops work on the hub. */
export function mayCall(state: CrmState, now: number, usageLimit: number): boolean {
  if (state.open_until > now) return false;
  if (!state.api_max || state.api_used === null || now - state.api_at > USAGE_MAX_AGE_MS) return true;
  return state.api_used / state.api_max < usageLimit;
}

/** The statement recording how a call went. After BREAKER_FAILURES in a row, calls pause. */
export function noteCall(env: Env, name: string, now: number, ok: boolean, usage?: CrmUsage): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO connector_state (connector, failures, open_until, api_used, api_max, api_at)
     VALUES (?1, CASE WHEN ?2 THEN 0 ELSE 1 END, 0, ?3, ?4, CASE WHEN ?3 IS NULL THEN 0 ELSE ?5 END)
     ON CONFLICT(connector) DO UPDATE SET
       failures   = CASE WHEN ?2 THEN 0 ELSE failures + 1 END,
       open_until = CASE WHEN ?2 THEN 0 WHEN failures + 1 >= ?6 THEN ?5 + ?7 ELSE open_until END,
       api_used   = COALESCE(?3, api_used), api_max = COALESCE(?4, api_max),
       api_at     = CASE WHEN ?3 IS NULL THEN api_at ELSE ?5 END`,
  ).bind(name, ok ? 1 : 0, usage?.used ?? null, usage?.max ?? null, now, BREAKER_FAILURES, BREAKER_PAUSE_MS);
}

export const crmAvailable = (ctx: Pick<HubContext, 'crm'>): boolean => ctx.crm;
