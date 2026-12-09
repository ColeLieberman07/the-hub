import { useCallback, useEffect, useState } from 'preact/hooks';
import { agentLabel } from '../lib/agents';
import { ApiError, type Api } from '../lib/api';
import { cx, timeAgo, useNow } from '../lib/format';
import type { ManagedAgent, NewKey } from '../lib/types';
import { Icon } from './Icons';
import { Button, ConfirmButton, EmptyState, Mono, Panel, PanelHeader, SkeletonRows } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="space-y-1">
      <p class="text-[11px] font-medium uppercase tracking-[0.06em] text-subtle">{label}</p>
      <div class="flex items-stretch gap-2">
        <code class="min-w-0 flex-1 select-all break-all rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-[12px] text-fg">{value}</code>
        <Button
          onClick={async () => {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </div>
  );
}

/** The key is in memory only while this dialog is open; closing it drops it for good. */
function KeyReveal({ k, onClose }: { k: NewKey; onClose: () => void }) {
  return (
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={`Key for ${k.agent}`}>
      <div class="fade-in w-full max-w-[640px] space-y-4 rounded-xl border border-line-strong bg-elev p-5 shadow-panel">
        <div class="flex items-start gap-3">
          <span class="flex h-8 w-8 items-center justify-center rounded-lg bg-sunken text-subtle">
            <Icon.Key size={16} />
          </span>
          <div>
            <h3 class="text-[14px] font-semibold">Key for {agentLabel(k.agent)}</h3>
            <p class="mt-0.5 text-[12.5px] text-muted">Copy it now. This is the only time it is shown; the hub keeps only a hash.</p>
          </div>
        </div>
        <CopyField label="Key" value={k.key} />
        <CopyField label="MCP connector URL (Claude, ChatGPT, Muse)" value={k.mcp_url} />
        <p class="text-[12px] text-muted">
          REST: send the key in the <Mono>{k.header}</Mono> header to <Mono>{k.rest_base}/&lt;tool&gt;</Mono>.
        </p>
        <div class="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            I’ve saved it
          </Button>
        </div>
      </div>
    </div>
  );
}

function Stat({ n, label }: { n: number; label: string }) {
  return (
    <div class="min-w-[72px]">
      <p class="tabular text-[15px] font-semibold text-fg">{n}</p>
      <p class="text-[11px] text-subtle">{label}</p>
    </div>
  );
}

function AgentCard({ a, palette, api, now, onKey, onChanged, notify }: { a: ManagedAgent; palette: string[]; api: Api; now: number; onKey: (k: NewKey) => void; onChanged: () => void; notify: Notify }) {
  const [picking, setPicking] = useState(false);
  const revoked = a.status === 'revoked';
  return (
    <li class={cx('space-y-3 px-4 py-4 sm:px-5', revoked && 'opacity-70')}>
      <div class="flex flex-wrap items-center gap-3">
        <button
          type="button"
          class="h-4 w-4 shrink-0 rounded-full ring-offset-2 ring-offset-[var(--panel)] hover:ring-2 hover:ring-line-strong"
          style={{ background: a.color }}
          title="Change colour"
          aria-label={`Change colour of ${a.name}`}
          onClick={() => setPicking((p) => !p)}
        />
        <span class="text-[14px] font-semibold">{agentLabel(a.name)}</span>
        <Mono class="text-subtle">{a.name}</Mono>
        <span class={cx('badge', revoked ? 'badge-failed' : 'badge-done')}>{revoked ? 'Revoked' : 'Active'}</span>
        <span class="ml-auto text-[12px] text-muted">{a.last_seen_at ? `last seen ${timeAgo(a.last_seen_at, now)}${a.last_tool ? ` · ${a.last_tool}` : ''}` : 'never connected'}</span>
      </div>
      {picking && (
        <div class="fade-in flex flex-wrap gap-2">
          {palette.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Use ${c}`}
              class={cx('h-6 w-6 rounded-full', c === a.color && 'ring-2 ring-fg ring-offset-2 ring-offset-[var(--panel)]')}
              style={{ background: c }}
              onClick={async () => {
                try {
                  await api.colorAgent(a.name, c);
                  setPicking(false);
                  onChanged();
                } catch (e) {
                  notify('error', (e as Error).message);
                }
              }}
            />
          ))}
        </div>
      )}
      <div class="flex flex-wrap items-center gap-x-6 gap-y-2">
        <Stat n={a.items_found} label="items found" />
        <Stat n={a.duplicates_blocked} label="duplicates blocked" />
        <Stat n={a.memories_saved} label="memories saved" />
        <div class="min-w-0">
          <p class="font-mono text-[12px] text-muted">{a.key_masked ?? 'no active key'}</p>
          <p class="text-[11px] text-subtle">
            {revoked ? `revoked ${timeAgo(a.revoked_at, now)}` : `key from ${timeAgo(a.key_created_at, now)}`}
            {a.source === 'imported' ? ' · imported from Worker secret' : ''}
          </p>
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <ConfirmButton
          label={revoked ? 'Issue new key' : 'Rotate key'}
          danger={!revoked}
          icon={<Icon.Key size={14} />}
          confirmText={
            revoked
              ? `Issue a new key for ${agentLabel(a.name)} and re-activate it?`
              : `Rotate ${agentLabel(a.name)}'s key? The current key and connector URL stop working immediately; you'll need to update ${agentLabel(a.name)} with the new one.`
          }
          onConfirm={async () => {
            try {
              onKey(await api.rotateAgent(a.name));
              onChanged();
            } catch (e) {
              notify('error', (e as Error).message);
            }
          }}
        />
        {!revoked && (
          <ConfirmButton
            label="Revoke"
            icon={<Icon.X size={14} />}
            confirmText={`Revoke ${agentLabel(a.name)}? Its key stops working on the next request. Its history stays. You can issue a new key later.`}
            onConfirm={async () => {
              try {
                await api.revokeAgent(a.name);
                notify('ok', `${agentLabel(a.name)} revoked`);
                onChanged();
              } catch (e) {
                notify('error', (e as Error).message);
              }
            }}
          />
        )}
        {revoked && a.source === 'dashboard' && (
          <ConfirmButton
            label="Delete agent"
            icon={<Icon.Trash size={14} />}
            confirmText={`Delete ${agentLabel(a.name)} from the list? Its history stays in the activity log.`}
            onConfirm={async () => {
              try {
                await api.deleteAgent(a.name);
                onChanged();
              } catch (e) {
                notify('error', (e as Error).message);
              }
            }}
          />
        )}
      </div>
    </li>
  );
}

export function AgentsView({ api, notify, rev }: { api: Api; notify: Notify; rev: number }) {
  const now = useNow(10_000);
  const [data, setData] = useState<{ agents: ManagedAgent[]; palette: string[] } | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reveal, setReveal] = useState<NewKey | null>(null);

  const load = useCallback(() => {
    api.agents().then(setData).catch((e) => notify('error', (e as Error).message));
  }, [api, notify]);
  useEffect(load, [load, rev]);

  const create = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setReveal(await api.createAgent(name.trim().toLowerCase()));
      setName('');
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the agent.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="space-y-6">
      <Panel>
        <PanelHeader icon={<Icon.Key size={15} />} title="New agent" />
        <form class="flex flex-wrap items-start gap-2 px-4 py-4 sm:px-5" onSubmit={create}>
          <div class="min-w-[220px] flex-1 sm:max-w-[320px]">
            <input
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              placeholder="name, e.g. extension"
              aria-label="Agent name"
              pattern="[a-zA-Z][a-zA-Z0-9-]{1,23}"
              required
              class="h-8 w-full rounded-lg border border-line bg-panel px-3 font-mono text-[12.5px] text-fg placeholder:text-subtle focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
            {error && <p class="mt-1.5 text-[12px] text-[var(--st-failed)]">{error}</p>}
          </div>
          <Button variant="primary" type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : 'Create agent and key'}
          </Button>
          <p class="basis-full text-[12px] text-muted">The key is shown once, with its connector URL. Agents identify themselves only by key.</p>
        </form>
      </Panel>

      <Panel>
        <PanelHeader icon={<Icon.Activity size={15} />} title="Agents" count={data?.agents.length} />
        {!data ? (
          <SkeletonRows rows={4} />
        ) : data.agents.length === 0 ? (
          <EmptyState icon={<Icon.Key size={16} />} title="No agents yet">
            Create one above.
          </EmptyState>
        ) : (
          <ul class="divide-y divide-line">
            {data.agents.map((a) => (
              <AgentCard key={a.name} a={a} palette={data.palette} api={api} now={now} onKey={setReveal} onChanged={load} notify={notify} />
            ))}
          </ul>
        )}
      </Panel>

      {reveal && <KeyReveal k={reveal} onClose={() => setReveal(null)} />}
    </div>
  );
}
