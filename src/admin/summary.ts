import { Hono } from 'hono';
import { connectorEnabled, connectors } from '../core/connectors';
import { HubError } from '../core/errors';
import { putSetting } from '../core/settings';
import { summaryOptions, summarySections, weeklySummary, type SummaryOptions } from '../core/summary';
import type { Env, HubContext } from '../env';
import { requireOwner } from './access';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };

/** The weekly summary and the hub-wide settings behind it. */
export const summaryAdmin = new Hono<AdminEnv>();

const needsEvents = (ctx: HubContext) => {
  if (!ctx.events) throw new HubError('not_configured', 'The summary needs database migration 0010.', { hint: 'Run: npm run db:migrate' });
};

summaryAdmin.get('/summary', async (c) => {
  const ctx = c.get('ctx');
  needsEvents(ctx);
  const week = c.req.query('week');
  const at = week === undefined ? ctx.now : Date.parse(week);
  if (Number.isNaN(at)) throw new HubError('validation_error', 'week must be a date in the week you want, like 2027-03-01.', { field: 'week' });
  const raw = c.req.query('offset');
  const offset = raw === undefined ? undefined : Number(raw);
  if (offset !== undefined && !(Number.isInteger(offset) && Math.abs(offset) <= 840)) throw new HubError('validation_error', 'offset is minutes east of UTC, -840..840.', { field: 'offset' });
  return c.json({ ok: true, ...(await weeklySummary(ctx, at, offset)) });
});

async function settings(ctx: HubContext) {
  return {
    summary: await summaryOptions(ctx),
    sections: summarySections.map((s) => ({ id: s.id, title: s.title })),
    connectors: await Promise.all(connectors.filter((c) => c.available?.(ctx) ?? true).map(async (c) => ({ name: c.name, label: c.label, enabled: await connectorEnabled(ctx, c.name), ...(c.ownPanel ? { own_panel: true } : {}) }))),
  };
}

summaryAdmin.get('/settings', async (c) => {
  needsEvents(c.get('ctx'));
  return c.json({ ok: true, ...(await settings(c.get('ctx'))) });
});

function summaryFrom(raw: unknown, was: SummaryOptions): SummaryOptions {
  const next = { ...was, ...(raw as Partial<SummaryOptions>) };
  const int = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  const ids = summarySections.map((s) => s.id);
  if (!int(next.week_start, 0, 6) || !int(next.utc_offset_minutes, -840, 840) || !(next.sections === null || (Array.isArray(next.sections) && next.sections.every((s) => ids.includes(s))))) {
    throw new HubError('validation_error', `summary: week_start 0-6, utc_offset_minutes -840..840, sections null or a list of ${ids.join(', ')}.`, { field: 'summary' });
  }
  return { week_start: next.week_start, utc_offset_minutes: next.utc_offset_minutes, sections: next.sections && [...new Set(next.sections)] };
}

summaryAdmin.put('/settings', requireOwner, async (c) => {
  const ctx = c.get('ctx');
  needsEvents(ctx);
  const body = (await c.req.json().catch(() => null)) as { summary?: unknown; connectors?: unknown } | null;
  const toggles = Object.entries(body?.connectors && typeof body.connectors === 'object' ? body.connectors : {});
  if (toggles.some(([name, on]) => typeof on !== 'boolean' || !connectors.some((x) => x.name === name && (x.available?.(ctx) ?? true)))) {
    throw new HubError('validation_error', 'connectors: {"<name>": true|false} for a connector this hub has.', { field: 'connectors' });
  }
  if (body?.summary && typeof body.summary === 'object') await putSetting(ctx, 'summary', summaryFrom(body.summary, await summaryOptions(ctx)));
  for (const [name, on] of toggles) await putSetting(ctx, `connector.${name}`, on);
  return c.json({ ok: true, ...(await settings(ctx)) });
});
