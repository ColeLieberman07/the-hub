import { useCallback, useEffect, useState } from 'preact/hooks';
import { agentLabel } from '../lib/agents';
import type { Api } from '../lib/api';
import { timeAgo, useNow } from '../lib/format';
import type { CrmMatch, CrmOverview, CrmWrite } from '../lib/types';
import { Icon } from './Icons';
import { Button, ConfirmButton, Mono, Panel, PanelHeader, SkeletonRows } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;
type Run = (work: () => Promise<CrmOverview>, done?: string) => Promise<void>;

const PROBLEM: Record<string, string> = {
  auth: 'it refused the sign-in',
  timeout: 'it did not answer in time',
  limit: 'its API limit is reached',
  error: 'it returned an error',
  not_set_up: 'the secrets are not set',
};

function Write({ w, name, api, now, run, notify }: { w: CrmWrite; name: string; api: Api; now: number; run: Run; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  const [matches, setMatches] = useState<CrmMatch[] | null>(null);
  const act = async (action: 'approve' | 'reject' | 'retry', done: string) => {
    setBusy(true);
    await run(() => api.crmWrite(name, w.id, action), done);
    setBusy(false);
  };
  return (
    <li class="space-y-2 px-4 py-3 sm:px-5">
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Mono class="text-fg">{w.contact}</Mono>
        <Mono class="min-w-0 truncate text-muted">{w.target}</Mono>
        <span class="ml-auto text-[12px] text-subtle">
          {agentLabel(w.agent)} · {timeAgo(w.done_at, now)}
        </span>
      </div>
      <p class="text-[12px] text-muted">
        Receipt: <Mono>{w.receipt}</Mono>
        {w.status === 'failed' && <span class="text-refused"> · Failed after {w.attempts} tries: {PROBLEM[w.error_code ?? 'error']}.</span>}
        {w.status === 'no_match' && <span> · Nobody there has this address. Add them, then retry.</span>}
        {w.status === 'choose' && <span> · Several records have this address.</span>}
      </p>
      <div class="flex flex-wrap gap-2">
        {w.status === 'approval' && (
          <Button variant="primary" disabled={busy} onClick={() => act('approve', `Approved ${w.contact}. Later writes for them go without asking.`)}>
            Approve
          </Button>
        )}
        {w.status === 'choose' && !matches && (
          <Button
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                setMatches((await api.crmMatches(name, w.id)).records);
              } catch (e) {
                notify('error', (e as Error).message);
              }
              setBusy(false);
            }}
          >
            Show matches
          </Button>
        )}
        {(w.status === 'failed' || w.status === 'no_match') && (
          <Button variant="primary" disabled={busy} onClick={() => act('retry', 'Trying again.')}>
            Retry
          </Button>
        )}
        <Button disabled={busy} onClick={() => act('reject', 'Removed. Nothing was written.')}>
          Reject
        </Button>
      </div>
      {matches && (
        <ul class="divide-y divide-line rounded-lg border border-line">
          {matches.map((m) => (
            <li key={m.id} class="flex flex-wrap items-center gap-3 px-3 py-2 text-[12.5px]">
              <span class="badge badge-muted">{m.type === 'contact' ? 'Contact' : 'Lead'}</span>
              <span>{m.name ?? m.id}</span>
              <span class="text-muted">{[m.owner && `owner ${m.owner}`, m.status].filter(Boolean).join(' · ')}</span>
              <Button class="ml-auto" disabled={busy} onClick={() => run(() => api.crmPick(name, w.id, m.id), 'Picked. Writes for this address go there from now on.')}>
                Use this one
              </Button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Group({ title, writes, ...rest }: { title: string; writes: CrmWrite[]; name: string; api: Api; now: number; run: Run; notify: Notify }) {
  if (!writes.length) return null;
  return (
    <div class="border-t border-line">
      <h3 class="px-4 pt-3 text-[11px] font-medium uppercase tracking-[0.06em] text-subtle sm:px-5">
        {title} ({writes.length})
      </h3>
      <ul class="divide-y divide-line">
        {writes.map((w) => (
          <Write key={w.id} w={w} {...rest} />
        ))}
      </ul>
    </div>
  );
}

export function CrmPanel({ name, label, api, notify, rev }: { name: string; label: string; api: Api; notify: Notify; rev: number }) {
  const [data, setData] = useState<CrmOverview | null>(null);
  const [testing, setTesting] = useState(false);
  const now = useNow(30_000);
  const load = useCallback(() => {
    api.crm(name).then(setData, (e) => notify('error', (e as Error).message));
  }, [api, name, notify]);
  useEffect(load, [load, rev]);

  const run: Run = async (work, done) => {
    try {
      setData(await work());
      if (done) notify('ok', done);
      // Sends happen after the answer; look again shortly.
      setTimeout(load, 2000);
    } catch (e) {
      notify('error', (e as Error).message);
      load();
    }
  };

  if (!data) return <Panel><SkeletonRows rows={3} /></Panel>;
  const of = (...statuses: CrmWrite['status'][]) => data.writes.filter((w) => statuses.includes(w.status));
  const queued = of('queued', 'sending').length;
  const written = of('written');
  const shared = { name, api, now, run, notify };
  return (
    <Panel>
      <PanelHeader icon={<Icon.Activity size={15} />} title={label}>
        <Button variant="ghost" onClick={load}>
          Refresh
        </Button>
        <Button
          disabled={testing || !data.configured}
          onClick={async () => {
            setTesting(true);
            try {
              const r = await api.crmTest(name);
              if (r.connected) notify('ok', `Connected to ${label}${r.org_type ? ` (${r.org_type})` : ''}.`);
              else notify('error', `Could not connect: ${PROBLEM[r.code ?? 'error']}.`);
            } catch (e) {
              notify('error', (e as Error).message);
            }
            setTesting(false);
            load();
          }}
        >
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
      </PanelHeader>
      <p class="px-4 pt-3 text-[12px] text-muted sm:px-5">
        Warns an agent before it contacts someone who was in touch recently, and adds a Task after an email or contact is done. Private items never go to {label}.
        {!data.configured && <span class="text-refused"> Not set up yet: see docs/SALESFORCE.md.</span>}
      </p>
      <div class="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-[12.5px] sm:px-5">
        <label class="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={data.enabled} onChange={() => run(() => api.crmSave(name, { enabled: !data.enabled }), data.enabled ? `${label} is off.` : 'Lookups are on.')} />
          Look up before contacting
        </label>
        <label class="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={data.write} disabled={!data.enabled} onChange={() => run(() => api.crmSave(name, { write: !data.write }), data.write ? 'Writes are off.' : 'Writes are on. Each new contact waits for your approval.')} />
          Add Tasks after done
        </label>
        <label class="flex items-center gap-2">
          Warn if contacted in the last
          <input
            type="number"
            min={1}
            max={365}
            value={data.recent_days}
            class="h-8 w-16 rounded-lg border border-line bg-panel px-2 text-[12.5px]"
            onChange={(e) => {
              const days = Number((e.target as HTMLInputElement).value);
              if (Number.isInteger(days) && days >= 1 && days <= 365) run(() => api.crmSave(name, { recent_days: days }), 'Saved.');
              else notify('error', 'Days must be 1 to 365.');
            }}
          />
          days
        </label>
      </div>
      <p class="px-4 pb-3 text-[12px] text-subtle sm:px-5">
        {data.usage ? `API calls used in the last 24 hours: ${data.usage.used.toLocaleString()} of ${data.usage.max?.toLocaleString()} (${timeAgo(data.usage.at!, now)})` : 'No API usage reported yet.'}
        {data.paused_until && <span class="text-refused"> · Calls are paused after repeated failures, until {new Date(data.paused_until).toLocaleTimeString()}.</span>}
        {queued > 0 && ` · ${queued} waiting to be sent`}
      </p>
      <Group title="Waiting for your approval" writes={of('approval')} {...shared} />
      <Group title="Pick a match" writes={of('choose')} {...shared} />
      <Group title="Not written" writes={of('failed', 'no_match')} {...shared} />
      {data.approved.length > 0 && (
        <div class="border-t border-line px-4 py-3 sm:px-5">
          <h3 class="mb-2 text-[11px] font-medium uppercase tracking-[0.06em] text-subtle">Approved contacts</h3>
          <ul class="space-y-2">
            {data.approved.map((a) => (
              <li key={a.contact} class="flex flex-wrap items-center gap-3">
                <Mono>{a.contact}</Mono>
                <span class="ml-auto">
                  <ConfirmButton
                    label="Revoke"
                    icon={<Icon.Unlock size={14} />}
                    confirmText={`Ask again before the next write for ${a.contact}? Unsent writes for them wait for approval.`}
                    onConfirm={() => run(() => api.crmRevoke(name, a.contact), 'Revoked.')}
                  />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {written.length > 0 && (
        <div class="border-t border-line px-4 py-3 sm:px-5">
          <h3 class="mb-2 text-[11px] font-medium uppercase tracking-[0.06em] text-subtle">Recently written</h3>
          <ul class="space-y-1 text-[12.5px]">
            {written.map((w) => (
              <li key={w.id} class="flex min-w-0 flex-wrap items-baseline gap-3">
                <Mono>{w.contact}</Mono>
                <Mono class="min-w-0 truncate text-muted">{w.target}</Mono>
                <span class="ml-auto text-[12px] text-subtle">{timeAgo(w.done_at, now)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
