import type { HubContext } from '../env';
import { listEntries, type AuditEntry } from './audit';
import { getSetting } from './settings';
import { iso } from './util';

/**
 * The weekly summary, built from the events the viewer may read in full. A new
 * section is a single entry in `summarySections`. Nothing here sends anything.
 */
export interface SummaryRow {
  label: string;
  value?: number;
  note?: string;
}

export interface SummarySection {
  id: string;
  title: string;
  build(events: AuditEntry[]): SummaryRow[];
}

const count = (events: AuditEntry[], of: (e: AuditEntry) => string): SummaryRow[] => {
  const n = new Map<string, number>();
  for (const e of events) n.set(of(e), (n.get(of(e)) ?? 0) + 1);
  return [...n].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
};
const items = (events: AuditEntry[], outcome: string) => events.filter((e) => e.kind === 'item' && e.outcome === outcome);
/** A blocked repeat of an action, the same rule as the dashboard's counter. */
const duplicate = (e: AuditEntry) => ['held', 'done'].includes((e.payload.block_reason as string | null) ?? 'held');
const list = (events: AuditEntry[]): SummaryRow[] => events.slice(0, 15).map((e) => ({ label: e.subject ?? e.label, ...(e.receipt || e.detail ? { note: e.receipt ?? e.detail! } : {}) }));

export const summarySections: SummarySection[] = [
  { id: 'totals', title: 'Activity', build: (es) => count(es, (e) => `${e.label}: ${e.outcome}`) },
  // Clicks in the dashboard are a person's, not an agent's.
  { id: 'people', title: 'By agent', build: (es) => count(es.filter((e) => !e.agent.endsWith('dashboard')), (e) => (e.agent.includes('/') || e.person === 'owner' ? e.agent : `${e.person}/${e.agent}`)) },
  { id: 'done', title: 'Finished', build: (es) => list(items(es, 'done')) },
  { id: 'duplicates', title: 'Duplicates blocked', build: (es) => list(items(es, 'refused').filter(duplicate)) },
  { id: 'failed', title: 'Failed', build: (es) => list(items(es, 'failed')) },
];

export interface SummaryOptions {
  /** 0 = Sunday … 6 = Saturday. */
  week_start: number;
  /** Where the week's midnight is, in minutes east of UTC. */
  utc_offset_minutes: number;
  /** Section ids to show, in this order; null = all. */
  sections: string[] | null;
}

export const DEFAULT_SUMMARY: SummaryOptions = { week_start: 1, utc_offset_minutes: 0, sections: null };

export async function summaryOptions(ctx: HubContext): Promise<SummaryOptions> {
  return { ...DEFAULT_SUMMARY, ...((await getSetting(ctx, 'summary')) as Partial<SummaryOptions> | null) };
}

const DAY = 86_400_000;
export function weekOf(at: number, o: Pick<SummaryOptions, 'week_start' | 'utc_offset_minutes'>): { from: number; to: number } {
  const offset = o.utc_offset_minutes * 60_000;
  const local = new Date(at + offset);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const from = midnight - ((local.getUTCDay() - o.week_start + 7) % 7) * DAY - offset;
  return { from, to: from + 7 * DAY };
}

const MAX_EVENTS = 5000;

/** `offset`: the viewer's own minutes east of UTC; without it the stored setting applies. */
export async function weeklySummary(ctx: HubContext, at = ctx.now, offset?: number) {
  const options = await summaryOptions(ctx);
  if (offset !== undefined) options.utc_offset_minutes = offset;
  const { from, to } = weekOf(at, options);
  const events: AuditEntry[] = [];
  let before: number | null = null;
  do {
    const page = await listEntries(ctx, { from, to, feed: true, limit: 1000, ...(before ? { before } : {}) });
    events.push(...page.entries);
    before = page.next_before;
  } while (before && events.length < MAX_EVENTS);
  const chosen = options.sections ? options.sections.flatMap((id) => summarySections.filter((s) => s.id === id)) : summarySections;
  return {
    from: iso(from)!,
    to: iso(to)!,
    events: events.length,
    truncated: before !== null,
    sections: chosen.map((s) => ({ id: s.id, title: s.title, rows: s.build(events) })),
  };
}
