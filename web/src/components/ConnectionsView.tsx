import { useCallback, useEffect, useState } from 'preact/hooks';
import type { Api } from '../lib/api';
import { cx, timeAgo, useNow } from '../lib/format';
import type { EmailConnection, EmailProvider, EmailState } from '../lib/types';
import { CrmPanel } from './CrmPanel';
import { Icon } from './Icons';
import { Button, ConfirmButton, EmptyState, Mono, Panel, PanelHeader, SkeletonRows } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;

const CATEGORY: Record<string, string> = {
  application: 'Application',
  interview: 'Interview',
  rejection: 'Rejection',
  deadline: 'Deadline',
  booking: 'Booking',
  receipt: 'Receipt',
};

function ConnectionRow({ c, api, now, onChanged, notify }: { c: EmailConnection; api: Api; now: number; onChanged: () => void; notify: Notify }) {
  const [syncing, setSyncing] = useState(false);
  const last = c.last_sync;
  return (
    <li class="space-y-3 px-4 py-4 sm:px-5">
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-[14px] font-semibold">{c.provider === 'gmail' ? 'Gmail' : 'Outlook'}</span>
        <Mono class="text-muted">{c.account}</Mono>
        <span class="ml-auto text-[12px] text-muted">
          {c.last_sync_at ? `synced ${timeAgo(c.last_sync_at, now)}` : 'never synced'}
          {last && !last.error ? ` · read ${last.read}, kept ${last.kept}${last.more ? ', more waiting' : ''}` : ''}
        </span>
      </div>
      {last?.error && <p class="text-[12px] text-refused">Last sync failed: {last.error}</p>}
      <div class="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={syncing}
          onClick={async () => {
            setSyncing(true);
            try {
              const { summary } = await api.emailSync(c.id);
              notify('ok', `Read ${summary.read} new email${summary.read === 1 ? '' : 's'}, kept ${summary.kept}.${summary.more ? ' More waiting: sync again.' : ''}`);
            } catch (e) {
              notify('error', (e as Error).message);
            } finally {
              setSyncing(false);
              onChanged();
            }
          }}
        >
          <Icon.Activity size={14} />
          {syncing ? 'Syncing…' : 'Sync now'}
        </Button>
        <label class="inline-flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-line px-3 text-[12.5px]">
          <input
            type="checkbox"
            checked={c.auto_sync}
            onChange={async (e) => {
              const auto = (e.target as HTMLInputElement).checked;
              try {
                await api.emailAuto(c.id, auto);
                notify('ok', auto ? 'Syncs every hour.' : 'Manual sync only.');
              } catch (err) {
                notify('error', (err as Error).message);
              }
              onChanged();
            }}
          />
          Sync hourly
        </label>
        <ConfirmButton
          label="Disconnect"
          icon={<Icon.Unlock size={14} />}
          confirmText={`Disconnect ${c.account}? Access is revoked where the provider allows it and the stored tokens are deleted. Facts already captured stay.`}
          onConfirm={async () => {
            try {
              const r = await api.emailDisconnect(c.id);
              notify('ok', r.note ?? 'Disconnected. Access revoked and tokens deleted.');
            } catch (e) {
              notify('error', (e as Error).message);
            }
            onChanged();
          }}
        />
      </div>
    </li>
  );
}

function ConnectButton({ p, api, notify, ready }: { p: EmailProvider; api: Api; notify: Notify; ready: boolean }) {
  const [busy, setBusy] = useState(false);
  const usable = p.configured && ready;
  return (
    <div class="flex flex-col gap-1">
      <Button
        disabled={!usable || busy}
        onClick={async () => {
          setBusy(true);
          try {
            const { url } = await api.emailConnect(p.id);
            location.href = url;
          } catch (e) {
            notify('error', (e as Error).message);
            setBusy(false);
          }
        }}
      >
        Connect {p.label}
      </Button>
      {!p.configured && <span class="text-[11px] text-subtle">Not set up yet: see EMAIL_SETUP.md</span>}
    </div>
  );
}

export function ConnectionsView({ api, notify, rev }: { api: Api; notify: Notify; rev: number }) {
  const [state, setState] = useState<EmailState | null>(null);
  // Empty until the database has migration 0011.
  const [crms, setCrms] = useState<Array<{ name: string; label: string }>>([]);
  useEffect(() => {
    api.crmList().then((r) => setCrms(r.connectors), (e) => notify('error', (e as Error).message));
  }, [api, notify]);
  const now = useNow(30_000);
  const load = useCallback(() => {
    api.email().then(setState, (e) => notify('error', (e as Error).message));
  }, [api, notify]);
  useEffect(load, [load, rev]);

  // Back from the provider's consent screen.
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const ok = q.get('email_connected');
    const err = q.get('email_error');
    if (ok) notify('ok', `${ok} connected. Sync is manual until you turn on hourly.`);
    if (err) notify('error', err);
    if (ok || err) history.replaceState(null, '', `/${location.hash}`);
  }, [notify]);

  if (!state) return <Panel><SkeletonRows rows={4} /></Panel>;
  return (
    <div class="space-y-6">
      {crms.map((c) => (
        <CrmPanel key={c.name} name={c.name} label={c.label} api={api} notify={notify} rev={rev} />
      ))}
      <Panel>
        <PanelHeader icon={<Icon.Lock size={15} />} title="Email accounts" count={state.connections.length}>
          <div class="flex gap-2">
            {state.providers.map((p) => (
              <ConnectButton key={p.id} p={p} api={api} notify={notify} ready={state.token_key} />
            ))}
          </div>
        </PanelHeader>
        <p class="border-b border-line px-4 pb-3 text-[12px] text-muted sm:px-5">
          Read-only access. Each sync reads new inbox emails' subject, sender and preview, and keeps only applications, interviews, rejections, deadlines, bookings and receipts as items or memories under the <Mono>email</Mono> agent. Full emails are never stored.
          {!state.token_key && <span class="text-refused"> Token encryption (TOKEN_KEY) is not set, so Connect is disabled.</span>}
        </p>
        {state.connections.length ? (
          <ul class="divide-y divide-line">
            {state.connections.map((c) => (
              <ConnectionRow key={c.id} c={c} api={api} now={now} onChanged={load} notify={notify} />
            ))}
          </ul>
        ) : (
          <EmptyState icon={<Icon.Lock size={18} />} title="No email accounts connected">
            Connect Gmail or Outlook to capture application updates, deadlines, bookings and receipts.
          </EmptyState>
        )}
      </Panel>

      <Panel>
        <PanelHeader icon={<Icon.Sparkle size={15} />} title="Recently captured" count={state.facts.length} />
        {state.facts.length ? (
          <ul class="divide-y divide-line">
            {state.facts.map((f) => (
              <li key={f.id} class="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 sm:px-5">
                <span class={cx('badge', f.category === 'rejection' ? 'badge-failed' : 'badge-found')}>{CATEGORY[f.category] ?? f.category}</span>
                <span class="min-w-0 flex-1 text-[13px]">{f.fact}</span>
                <span class="text-[12px] text-subtle">
                  {f.sender_domain ?? 'unknown sender'}
                  {f.email_date ? ` · ${f.email_date.slice(0, 10)}` : ''}
                </span>
                {f.link && (
                  <a class="text-[12px] text-accent hover:underline" href={f.link} target="_blank" rel="noopener noreferrer">
                    Open email
                  </a>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<Icon.Sparkle size={18} />} title="Nothing captured yet">
            After a sync, what was kept shows up here with a link back to the email.
          </EmptyState>
        )}
      </Panel>
    </div>
  );
}
