import { useCallback, useEffect, useState } from 'preact/hooks';
import { agentLabel, personName } from '../lib/agents';
import type { Api } from '../lib/api';
import { fullDate } from '../lib/format';
import type { HubEvent, Selection, Viewer } from '../lib/types';
import { selectionFor } from './ActivityFeed';
import { Icon } from './Icons';
import { Button, EmptyState, Mono, Panel, PanelHeader, Select, SkeletonRows } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;
type Filters = Record<'person' | 'agent' | 'topic' | 'status' | 'from' | 'to', string>;

const NONE: Filters = { person: '', agent: '', topic: '', status: '', from: '', to: '' };
const STATUSES = ['found', 'shortlisted', 'in_progress', 'claimed', 'done', 'failed', 'dismissed', 'released', 'refused', 'reopened', 'stored', 'replaced', 'forgotten', 'shared', 'unshared'];
const FIELD = 'h-8 rounded-lg border border-line bg-panel px-3 text-[12.5px] text-fg placeholder:text-subtle focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/20';

/** The viewer's own calendar days, as timestamps; "to" includes that whole day. */
function query(f: Filters): Record<string, string> {
  const day = (d: string, add: number) => {
    const t = new Date(`${d}T00:00:00`);
    t.setDate(t.getDate() + add);
    return t.toISOString();
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) if (v.trim()) out[k] = v.trim();
  if (out.from) out.from = day(out.from, 0);
  if (out.to) out.to = day(out.to, 1);
  return out;
}

function Entry({ e, onSelect }: { e: HubEvent; onSelect: (s: Selection) => void }) {
  const opens = selectionFor(e);
  return (
    <li class="grid grid-cols-1 gap-x-4 gap-y-1 px-4 py-2.5 text-[12.5px] sm:grid-cols-[150px_180px_1fr] sm:px-5">
      <time class="tabular text-subtle" dateTime={e.at}>
        {fullDate(e.at)}
      </time>
      <span class="truncate text-muted">{e.redacted ? personName(e.person) : agentLabel(e.agent)}</span>
      {e.redacted ? (
        <span class="flex items-center gap-1.5 text-subtle">
          <Icon.Lock size={12} /> Private activity
        </span>
      ) : (
        <div class="min-w-0">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="badge badge-muted">
              {e.label}: {e.outcome.replaceAll('_', ' ')}
            </span>
            {opens ? (
              <button type="button" class="min-w-0 truncate text-left hover:underline" onClick={() => onSelect(opens)}>
                <Mono class="text-fg">{e.subject}</Mono>
              </button>
            ) : (
              <Mono class="min-w-0 truncate text-fg">{e.subject}</Mono>
            )}
            {e.topic && <span class="text-subtle">{e.topic}</span>}
          </div>
          {e.detail && <p class="mt-1 break-words text-muted">{e.detail}</p>}
          {e.receipt && <p class="mt-0.5 break-all text-subtle">Receipt: {e.receipt}</p>}
        </div>
      )}
    </li>
  );
}

export function AuditView({ api, viewer, notify, rev, agents, onSelect }: { api: Api; viewer: Viewer; notify: Notify; rev: number; agents: Array<{ value: string; label: string }>; onSelect: (s: Selection) => void }) {
  const [filters, setFilters] = useState<Filters>(NONE);
  const [people, setPeople] = useState<string[]>([]);
  const [entries, setEntries] = useState<HubEvent[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [formats, setFormats] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify(filters);
  const set = (k: keyof Filters) => (v: string) => setFilters((f) => ({ ...f, [k]: v }));
  const fail = useCallback((e: unknown) => notify('error', e instanceof Error ? e.message : 'Something went wrong'), [notify]);

  useEffect(() => {
    if (viewer.team) api.team().then((t) => setPeople(t.people.map((p) => p.id)), fail);
  }, [api, viewer.team]);

  // The first page again when the filters or the hub change.
  useEffect(() => {
    let stale = false;
    const id = setTimeout(() => {
      api.audit(query(filters)).then((r) => {
        if (stale) return;
        setEntries(r.entries);
        setNext(r.next_before);
        setFormats(r.formats);
      }, fail);
    }, 250);
    return () => {
      stale = true;
      clearTimeout(id);
    };
  }, [api, key, rev]);

  const more = async () => {
    setBusy(true);
    try {
      const r = await api.audit({ ...query(filters), before: String(next) });
      setEntries((e) => [...(e ?? []), ...r.entries]);
      setNext(r.next_before);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const download = async (format: string) => {
    try {
      const { file, truncated } = await api.auditExport(format, query(filters));
      const url = URL.createObjectURL(file);
      const a = Object.assign(document.createElement('a'), { href: url, download: `hub-audit.${format}` });
      a.click();
      URL.revokeObjectURL(url);
      notify('ok', truncated ? 'Exported the newest 10,000. Narrow the dates for the rest.' : 'Exported');
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div class="space-y-4">
      <div class="flex flex-wrap items-center gap-2">
        {viewer.team && <Select label="Anyone" value={filters.person} onChange={set('person')} options={people.map((p) => ({ value: p, label: personName(p) }))} />}
        <Select label="All agents" value={filters.agent} onChange={set('agent')} options={agents} />
        <Select label="All statuses" value={filters.status} onChange={set('status')} options={STATUSES.map((s) => ({ value: s, label: (s[0]!.toUpperCase() + s.slice(1)).replace('_', ' ') }))} />
        <input class={FIELD} placeholder="Topic" aria-label="Topic" value={filters.topic} onInput={(e) => set('topic')((e.target as HTMLInputElement).value)} />
        {(['from', 'to'] as const).map((k) => (
          <label key={k} class="flex items-center gap-1.5 text-[12.5px] text-muted">
            {k === 'from' ? 'From' : 'To'}
            <input type="date" class={FIELD} value={filters[k]} onChange={(e) => set(k)((e.target as HTMLInputElement).value)} />
          </label>
        ))}
        {key !== JSON.stringify(NONE) && (
          <Button variant="ghost" onClick={() => setFilters(NONE)}>
            Clear
          </Button>
        )}
      </div>

      <Panel>
        <PanelHeader icon={<Icon.Activity size={15} />} title="Audit log" count={entries?.length}>
          {formats.map((f) => (
            <Button key={f} onClick={() => download(f)}>
              Export {f.toUpperCase()}
            </Button>
          ))}
        </PanelHeader>
        {viewer.team && viewer.owner && (
          <p class="border-b border-line px-4 py-2.5 text-[12px] text-muted sm:px-5">
            Teammates’ private work shows as a person and a time. Filtering by agent, status or topic leaves those rows out.
          </p>
        )}
        {entries === null ? (
          <SkeletonRows rows={6} />
        ) : entries.length === 0 ? (
          <EmptyState icon={<Icon.Search />} title="Nothing matches" />
        ) : (
          <ul class="divide-y divide-line">
            {entries.map((e) => (
              <Entry key={e.id} e={e} onSelect={onSelect} />
            ))}
          </ul>
        )}
        {next !== null && (
          <div class="flex justify-center border-t border-line p-3">
            <Button onClick={more} disabled={busy}>
              {busy ? 'Loading…' : 'Older'}
            </Button>
          </div>
        )}
      </Panel>
    </div>
  );
}
