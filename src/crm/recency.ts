/** What a claim is told about the person, from the CRM's records. No I/O. */
import type { CrmRecord } from './types';

export const DAY_MS = 86_400_000;

export interface ExternalActivity {
  source: string;
  /** Null: the person is there but has no activity on record. */
  days_ago: number | null;
  /** The owner's agents only. */
  owner?: string | null;
  status?: string | null;
  records?: number;
}

export interface Advice {
  note: string;
  activity?: ExternalActivity;
}

const ago = (days: number) => (days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`);

/**
 * A teammate learns only that there was recent activity and how long ago: the
 * CRM login may see more than they should. The owner's agents also get who owns
 * the record and its status.
 */
export function advise(source: { name: string; label: string }, records: CrmRecord[], now: number, recentDays: number, isOwner: boolean): Advice | null {
  const newest = [...records].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
  const days = newest?.lastActivityAt ? Math.max(0, Math.floor((now - newest.lastActivityAt) / DAY_MS)) : null;
  const recent = days !== null && days <= recentDays;
  const warning = `${source.label} WARNING: recent activity with this person ${ago(days ?? 0)}`;
  const check = 'Check with the user before contacting them.';
  if (!isOwner) return recent ? { note: `${warning}. ${check}`, activity: { source: source.name, days_ago: days } } : null;
  if (!newest) return { note: `${source.label}: this person is not in it.` };
  const who = [newest.owner && `owner ${newest.owner}`, newest.status && `status ${newest.status}`, records.length > 1 && `${records.length} matching records`].filter(Boolean).join(', ');
  const about = who ? ` (${who})` : '';
  return {
    note: recent ? `${warning}${about}. ${check}` : `${source.label}: no activity in the last ${recentDays} days${about}.`,
    activity: { source: source.name, days_ago: days, owner: newest.owner, status: newest.status, records: records.length },
  };
}

/** Which record a write goes to. Null: the owner has to pick. */
export function chooseRecord(records: CrmRecord[], picked: string | null): CrmRecord | null {
  const chosen = records.find((r) => r.id === picked);
  if (chosen) return chosen;
  const contacts = records.filter((r) => r.type === 'contact');
  const leads = records.filter((r) => r.type === 'lead');
  if (contacts.length) return contacts.length === 1 ? contacts[0]! : null;
  return leads.length === 1 ? leads[0]! : null;
}
