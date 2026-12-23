import { Hono } from 'hono';
import { listEntries, type AuditEntry, type AuditFilter } from '../core/audit';
import { HubError } from '../core/errors';
import { exportFormats } from '../core/export';
import type { Env, HubContext } from '../env';

type AdminEnv = { Bindings: Env; Variables: { ctx: HubContext } };

export const MAX_PAGE = 200;
export const MAX_EXPORT = 10_000;
const DAY = 86_400_000;

/** The audit log: what happened, filtered, a page at a time or as a file. */
export const auditAdmin = new Hono<AdminEnv>();

auditAdmin.use('*', async (c, next) => {
  if (!c.get('ctx').events) throw new HubError('not_configured', 'The audit log needs database migration 0010.', { hint: 'Run: npm run db:migrate' });
  await next();
});

/** A date ('2027-03-01', whole UTC days) or a full timestamp. `end` makes a date include that day. */
function when(raw: string, field: string, end: boolean): number {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const t = Date.parse(raw);
  if (Number.isNaN(t)) throw new HubError('validation_error', `${field} must be a date like 2027-03-01 or an ISO timestamp.`, { field });
  return day && end ? t + DAY : t;
}

function filterFrom(q: Record<string, string>, limit: number): AuditFilter {
  const f: AuditFilter = { limit };
  for (const key of ['person', 'agent', 'topic', 'status'] as const) if (q[key]) f[key] = q[key].slice(0, 80);
  if (q.from) f.from = when(q.from, 'from', false);
  if (q.to) f.to = when(q.to, 'to', true);
  if (q.before) {
    f.before = Number(q.before);
    if (!Number.isInteger(f.before) || f.before <= 0) throw new HubError('validation_error', 'before must be an event id.', { field: 'before' });
  }
  return f;
}

auditAdmin.get('/', async (c) => {
  const q = c.req.query();
  const asked = q.limit === undefined ? 50 : Number(q.limit);
  if (!Number.isInteger(asked) || asked < 1) throw new HubError('validation_error', `limit must be 1-${MAX_PAGE}.`, { field: 'limit' });
  return c.json({ ok: true, formats: exportFormats.map((f) => f.id), ...(await listEntries(c.get('ctx'), filterFrom(q, Math.min(asked, MAX_PAGE)))) });
});

auditAdmin.get('/export', async (c) => {
  const q = c.req.query();
  const format = exportFormats.find((f) => f.id === (q.format ?? 'csv'));
  if (!format) throw new HubError('validation_error', `format must be one of ${exportFormats.map((f) => f.id).join(', ')}.`, { field: 'format' });
  const filter = filterFrom(q, 1000);
  const entries: AuditEntry[] = [];
  let more: number | null = filter.before ?? null;
  do {
    const page = await listEntries(c.get('ctx'), { ...filter, ...(more ? { before: more } : {}), limit: Math.min(1000, MAX_EXPORT - entries.length) });
    entries.push(...page.entries);
    more = page.next_before;
  } while (more && entries.length < MAX_EXPORT);
  return new Response(format.render(entries), {
    headers: {
      'content-type': format.contentType,
      'content-disposition': `attachment; filename="hub-audit.${format.id}"`,
      'x-content-type-options': 'nosniff',
      // Older events were left out: narrow the filters, or continue with before=<this>.
      ...(more ? { 'x-hub-truncated-before': String(more) } : {}),
      'cache-control': 'no-store',
    },
  });
});
