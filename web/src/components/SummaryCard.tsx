import { useEffect, useState } from 'preact/hooks';
import { agentLabel } from '../lib/agents';
import type { Api } from '../lib/api';
import type { HubSettings, WeeklySummary } from '../lib/types';
import { Icon } from './Icons';
import { Button, Mono, Panel, PanelHeader, Select } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEK = 7 * 86_400_000;
const short = (iso: string | number) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

function Options({ data, save }: { data: HubSettings; save: (body: Parameters<Api['saveSettings']>[0]) => void }) {
  const shown = data.summary.sections ?? data.sections.map((s) => s.id);
  const summary = (change: Partial<HubSettings['summary']>) => save({ summary: change });
  return (
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-3 text-[12.5px] text-muted sm:px-5">
      <span>Week starts</span>
      <Select label="Day" value={String(data.summary.week_start)} onChange={(v) => v && summary({ week_start: Number(v) })} options={DAYS.map((d, i) => ({ value: String(i), label: d }))} />
      {data.sections.map((s) => (
        <label key={s.id} class="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={shown.includes(s.id)}
            onChange={() => summary({ sections: data.sections.map((x) => x.id).filter((id) => (id === s.id ? !shown.includes(id) : shown.includes(id))) })}
          />
          {s.title}
        </label>
      ))}
      {data.connectors.filter((c) => !c.own_panel).map((c) => (
        <label key={c.name} class="flex items-center gap-1.5">
          <input type="checkbox" checked={c.enabled} onChange={() => save({ connectors: { [c.name]: !c.enabled } })} />
          Connect {c.label}
        </label>
      ))}
    </div>
  );
}

export function SummaryCard({ api, owner, notify, rev }: { api: Api; owner: boolean; notify: Notify; rev: number }) {
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState(false);
  const [back, setBack] = useState(0);
  const [data, setData] = useState<WeeklySummary | null>(null);
  const [settings, setSettings] = useState<HubSettings | null>(null);
  const [saved, setSaved] = useState(0);
  const fail = (e: unknown) => notify('error', e instanceof Error ? e.message : 'Something went wrong');

  useEffect(() => {
    let stale = false;
    api.summary(back ? new Date(Date.now() - back * WEEK).toISOString() : undefined).then((s) => !stale && setData(s), fail);
    return () => {
      stale = true;
    };
  }, [api, back, rev, saved]);

  useEffect(() => {
    if (editing) api.settings().then(setSettings, fail);
  }, [api, editing]);

  const save = (body: Parameters<Api['saveSettings']>[0]) =>
    api.saveSettings(body).then((s) => {
      setSettings(s);
      setSaved((n) => n + 1);
    }, fail);

  const sections = data?.sections.filter((s) => s.rows.length) ?? [];
  return (
    <Panel>
      <PanelHeader icon={<Icon.Activity size={15} />} title={data ? `Week of ${short(data.from)} to ${short(Date.parse(data.to) - 1)}` : 'This week'} count={data?.events}>
        <Button variant="ghost" onClick={() => setBack((b) => b + 1)}>
          Earlier
        </Button>
        <Button variant="ghost" onClick={() => setBack((b) => b - 1)} disabled={back === 0}>
          Later
        </Button>
        {owner && (
          <Button variant="ghost" onClick={() => setEditing((e) => !e)} aria-expanded={editing}>
            Options
          </Button>
        )}
        <Button variant="ghost" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? 'Hide' : 'Show'}
        </Button>
      </PanelHeader>
      {editing && settings && <Options data={settings} save={save} />}
      {open &&
        (sections.length === 0 ? (
          <p class="px-4 py-4 text-[12.5px] text-muted sm:px-5">{data ? 'Nothing recorded this week.' : 'Loading…'}</p>
        ) : (
          <div class="grid grid-cols-1 gap-x-8 gap-y-5 px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-3">
            {sections.map((s) => (
              <div key={s.id} class="min-w-0">
                <h3 class="mb-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-subtle">{s.title}</h3>
                <ul class="space-y-1 text-[12.5px]">
                  {s.rows.slice(0, 6).map((r, i) => (
                    <li key={i} class="flex min-w-0 items-baseline gap-2">
                      <Mono class="min-w-0 truncate text-fg">{s.id === 'people' ? agentLabel(r.label) : r.label}</Mono>
                      {r.note && <span class="min-w-0 truncate text-muted">{r.note}</span>}
                      {r.value !== undefined && <span class="tabular ml-auto text-muted">{r.value}</span>}
                    </li>
                  ))}
                  {s.rows.length > 6 && <li class="text-subtle">and {s.rows.length - 6} more</li>}
                </ul>
              </div>
            ))}
          </div>
        ))}
      {data?.truncated && <p class="border-t border-line px-4 py-2 text-[12px] text-subtle sm:px-5">Counts cover the newest 5,000 events of the week.</p>}
    </Panel>
  );
}
