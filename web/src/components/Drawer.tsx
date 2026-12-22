import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { agentLabel, personName } from '../lib/agents';
import { ApiError, type Api } from '../lib/api';
import { countdown, cx, fullDate, timeAgo, useNow } from '../lib/format';
import { isDuplicate, type MemoryDetail, type Selection, type TargetDetail, type Viewer } from '../lib/types';
import { Icon } from './Icons';
import { AgentDot, AgentName, Button, ConfirmButton, KindLabel, Mono, StatusBadge } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;


function Field({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="min-w-0">
      <dt class="text-[11px] font-medium uppercase tracking-[0.06em] text-subtle">{label}</dt>
      <dd class="mt-1 truncate text-[13px] text-fg">{children}</dd>
    </div>
  );
}

function SectionTitle({ children }: { children: ComponentChildren }) {
  return <h3 class="mb-3 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-subtle">{children}</h3>;
}

/** What an agent logged as proof; only http(s) values become links. */
function Receipt({ value }: { value: string }) {
  return /^https?:\/\//.test(value) ? (
    <a href={value} target="_blank" rel="noopener noreferrer" class="break-all text-accent hover:underline">
      {value}
    </a>
  ) : (
    <Mono class="break-all">{value}</Mono>
  );
}

// ── target ──────────────────────────────────────────────────────────────────

/** The server decides; this only hides buttons it would refuse. Someone else's agent reads 'person/agent'. */
const mayManage = (viewer: Viewer, holder: string | null) => viewer.owner || !holder?.includes('/');

function TargetView({ detail, actionId, viewer, api, notify, reload, onChanged }: { detail: TargetDetail; actionId?: number; viewer: Viewer; api: Api; notify: Notify; reload: () => void; onChanged: () => void }) {
  const now = useNow(1000);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      notify('ok', ok);
      reload();
      onChanged();
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Something went wrong.');
    }
  };

  return (
    <>
      <div class="space-y-5 px-5 py-5 sm:px-6">
        <div>
          <div class="mb-2 flex items-center gap-2">
            <StatusBadge status={detail.state} />
            {detail.holder && <AgentName agent={detail.holder} />}
          </div>
          <Mono class="block break-all text-[15px] text-fg">{detail.target}</Mono>
        </div>

        <p class="rounded-lg border border-line bg-sunken px-3.5 py-2.5 text-[12.5px] leading-relaxed text-muted">{detail.advice}</p>

        {detail.private && (
          <p class="flex items-start gap-2 text-[12.5px] leading-relaxed text-muted">
            <Icon.Lock size={14} class="mt-0.5 shrink-0 text-subtle" />
            Private: its owner hasn’t shared this topic, so you see only that it is taken, by whom and when.
          </p>
        )}

        <dl class="grid grid-cols-2 gap-4">
          <Field label="State">{detail.state}</Field>
          <Field label="Holder">{detail.holder ? agentLabel(detail.holder) : '-'}</Field>
          <Field label="Topic">{detail.topic ?? '-'}</Field>
          <Field label="Expires">{detail.expires_at ? <span class="tabular font-mono">{countdown(detail.expires_at, now).label}</span> : '-'}</Field>
          <Field label="Last change">{detail.updated_at ? timeAgo(detail.updated_at, now) : '-'}</Field>
          {detail.receipt && (
            <Field label="Receipt">
              <Receipt value={detail.receipt} />
            </Field>
          )}
        </dl>

        {detail.steps && (
          <ul class="divide-y divide-line rounded-lg border border-line">
            {detail.steps.map((s) => (
              <li key={s.step} class="flex flex-wrap items-center gap-2 px-3 py-2 text-[12.5px]">
                <Mono>{s.step}</Mono>
                <StatusBadge status={s.state} />
                {s.holder && <span class="text-muted">{agentLabel(s.holder)}</span>}
                {s.receipt && <Receipt value={s.receipt} />}
                <span class="ml-auto">
                  {s.state === 'in_progress' && mayManage(viewer, s.holder) && (
                    <ConfirmButton label="Release" icon={<Icon.Unlock size={14} />} danger={false} confirmText={`Release step ${s.step}?`} onConfirm={() => run(() => api.release(detail.target, s.step), 'Step released')} />
                  )}
                  {s.state === 'done' && mayManage(viewer, s.holder) && (
                    <ConfirmButton label="Reopen" icon={<Icon.Reopen size={14} />} danger={false} confirmText={`Reopen step ${s.step}? Agents will be able to do it again.`} onConfirm={() => run(() => api.reopen(detail.target, s.step), 'Step reopened')} />
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}

        {mayManage(viewer, detail.holder) && (detail.state === 'claimed' || detail.state === 'in_progress' || detail.state === 'done' || detail.state === 'dismissed') && (
          <div class="flex flex-wrap gap-2">
            {(detail.state === 'claimed' || detail.state === 'in_progress') && (
              <ConfirmButton
                label="Release claim"
                icon={<Icon.Unlock size={14} />}
                danger={false}
                confirmText={`Release ${agentLabel(detail.holder)}'s claim? Other agents will be able to claim this item immediately.`}
                onConfirm={() => run(() => api.release(detail.target), 'Claim released')}
              />
            )}
            {(detail.state === 'done' || detail.state === 'dismissed') && (
              <ConfirmButton
                label="Reopen"
                icon={<Icon.Reopen size={14} />}
                danger={false}
                confirmText="Reopen this item? It becomes free again (e.g. a recurring task next cycle). A 'reopened' event is recorded."
                onConfirm={() => run(() => api.reopen(detail.target), 'Item reopened')}
              />
            )}
          </div>
        )}
      </div>

      <div class="border-t border-line px-5 py-5 sm:px-6">
        <SectionTitle>History · {detail.history.length} events</SectionTitle>
        <ol class="relative space-y-0">
          {detail.history.map((a, i) => (
            <li key={a.id} class={cx('relative pb-5 pl-6', a.id === actionId && 'rounded-lg')}>
              {i < detail.history.length - 1 && <span class="absolute left-[3.5px] top-3 h-full w-px bg-line-strong" />}
              <span class="absolute left-0 top-[5px]">
                <AgentDot agent={a.agent} ring={a.id === actionId} />
              </span>
              <div class={cx('-mx-2 -my-1 rounded-lg px-2 py-1', a.id === actionId && 'bg-accent-soft')}>
                <div class="flex flex-wrap items-center gap-2">
                  <StatusBadge status={a.status} muted={a.status === 'refused' && !isDuplicate(a)} />
                  {a.step && <Mono class="text-[11px] text-subtle">#{a.step}</Mono>}
                  <span class="text-[12.5px] text-fg">{agentLabel(a.agent)}</span>
                  <time class="tabular ml-auto text-[11.5px] text-subtle" title={fullDate(a.created_at)}>
                    {timeAgo(a.created_at, now)}
                  </time>
                </div>
                {a.note && <p class="mt-1.5 text-[12.5px] leading-relaxed text-muted">{a.note}</p>}
                {a.receipt && (
                  <p class="mt-1 text-[12px] text-muted">
                    Receipt: <Receipt value={a.receipt} />
                  </p>
                )}
                {a.url && (
                  <a href={a.url} target="_blank" rel="noopener noreferrer" class="mt-1 inline-flex max-w-full items-center gap-1 truncate text-[12px] text-accent hover:underline">
                    <Icon.ArrowRight size={11} />
                    <span class="truncate">{a.url.replace(/^https?:\/\/(www\.)?/, '')}</span>
                  </a>
                )}
                <div class="mt-1.5 flex items-center gap-2 text-[11px] text-subtle">
                  <Mono class="text-[11px]">#{a.id}</Mono>
                  <span>·</span>
                  <span title="Key that made this change">
                    key <Mono class="text-[11px]">{a.source_key}</Mono>
                  </span>
                  {a.claim_expires_at && (
                    <>
                      <span>·</span>
                      <span>ttl until {fullDate(a.claim_expires_at)}</span>
                    </>
                  )}
                </div>
                {a.id === actionId && viewer.owner && (
                  <div class="mt-3">
                    <ConfirmButton
                      label="Delete event"
                      icon={<Icon.Trash size={14} />}
                      confirmText={`Permanently delete event #${a.id} from the history? Use this for test data only; the target's current state is not changed.`}
                      onConfirm={() => run(() => api.deleteAction(a.id), `Event #${a.id} deleted`)}
                    />
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </>
  );
}

// ── memory ──────────────────────────────────────────────────────────────────

function MemoryView({ detail, viewer, api, notify, reload, onChanged, onSelect }: { detail: MemoryDetail; viewer: Viewer; api: Api; notify: Notify; reload: () => void; onChanged: () => void; onSelect: (s: Selection) => void }) {
  const now = useNow(30_000);
  const m = detail.chain.find((x) => x.id === detail.id)!;
  const status = m.active ? 'Active' : m.replaced_by ? 'Replaced' : 'Forgotten';

  return (
    <>
      <div class="space-y-5 px-5 py-5 sm:px-6">
        <div>
          <div class="mb-3 flex items-center gap-2">
            <KindLabel kind={m.kind} />
            <span class={cx('text-[12px] font-medium', m.active ? 'text-[var(--st-done)]' : 'text-subtle')}>{status}</span>
          </div>
          <p class={cx('text-[16px] leading-[1.55] tracking-[-0.01em]', m.active ? 'text-fg' : 'text-subtle line-through')}>{m.fact}</p>
        </div>

        <dl class="grid grid-cols-2 gap-4">
          <Field label="Topic">
            <Mono>{m.topic}</Mono>
          </Field>
          <Field label="Id">
            <Mono>{m.id}</Mono>
          </Field>
          <Field label="Source">
            <AgentName agent={m.source_agent} />
          </Field>
          {viewer.team && m.user && <Field label="Person">{m.user === viewer.me ? 'You' : personName(m.user)}</Field>}
          <Field label="Created">{fullDate(m.created_at)}</Field>
          {m.forgotten_at && <Field label="Forgotten">{fullDate(m.forgotten_at)}</Field>}
        </dl>

        {m.active && (!m.user || m.user === viewer.me) && (
          <ConfirmButton
            label="Forget"
            icon={<Icon.Trash size={14} />}
            confirmText="Forget this fact? Agents stop seeing it in briefing and recall. It stays visible here under History."
            onConfirm={async () => {
              try {
                await api.forget(m.id);
                notify('ok', 'Fact forgotten');
                reload();
                onChanged();
              } catch (e) {
                notify('error', e instanceof ApiError ? e.message : 'Something went wrong.');
              }
            }}
          />
        )}
      </div>

      <div class="border-t border-line px-5 py-5 sm:px-6">
        <SectionTitle>Versions · {detail.chain.length}</SectionTitle>
        {detail.chain.length === 1 ? (
          <p class="text-[12.5px] text-subtle">This fact has never been replaced.</p>
        ) : (
          <ol class="space-y-2">
            {detail.chain.map((v, i) => (
              <li key={v.id}>
                <button
                  type="button"
                  onClick={() => onSelect({ type: 'memory', id: v.id })}
                  class={cx(
                    'w-full rounded-lg border px-3 py-2.5 text-left transition-colors hover:border-line-strong',
                    v.id === detail.id ? 'border-accent/50 bg-accent-soft' : 'border-line',
                  )}
                >
                  <div class="flex items-center gap-2 text-[11px] text-subtle">
                    <span class="font-medium">v{i + 1}</span>
                    <Mono class="text-[11px]">{v.id}</Mono>
                    <span class="ml-auto inline-flex items-center gap-1.5">
                      <AgentDot agent={v.source_agent} size={6} />
                      {timeAgo(v.created_at, now)}
                    </span>
                  </div>
                  <p class={cx('mt-1 text-[12.5px] leading-relaxed', v.active ? 'text-fg' : 'text-subtle line-through')}>{v.fact}</p>
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </>
  );
}

// ── shell ───────────────────────────────────────────────────────────────────

export function Drawer({ selection, viewer, api, onClose, onSelect, onChanged, notify }: { selection: Selection | null; viewer: Viewer; api: Api; onClose: () => void; onSelect: (s: Selection) => void; onChanged: () => void; notify: Notify }) {
  const [data, setData] = useState<{ kind: 'target'; d: TargetDetail } | { kind: 'memory'; d: MemoryDetail } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!selection) return;
    let cancelled = false;
    setError(null);
    const load = selection.type === 'target' ? api.target(selection.target).then((d) => ({ kind: 'target' as const, d })) : api.memory(selection.id).then((d) => ({ kind: 'memory' as const, d }));
    load
      .then((r) => !cancelled && setData(r))
      .catch((e) => !cancelled && setError(e instanceof ApiError ? e.message : 'Could not load details.'));
    return () => {
      cancelled = true;
    };
  }, [selection, api, nonce]);

  useEffect(() => {
    if (!selection) setData(null);
  }, [selection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!selection) return null;
  const reload = () => setNonce((n) => n + 1);
  const matches = data && ((data.kind === 'target' && selection.type === 'target' && data.d.target === selection.target) || (data.kind === 'memory' && selection.type === 'memory' && data.d.id === selection.id));

  return (
    <div class="fixed inset-0 z-40">
      <div class="fade-in absolute inset-0 bg-black/30 backdrop-blur-[1px]" onClick={onClose} />
      <div class="drawer-in absolute inset-y-0 right-0 flex w-full max-w-[460px] flex-col border-l border-line bg-panel shadow-2xl" role="dialog" aria-modal="true" aria-label="Details">
        <header class="flex h-14 shrink-0 items-center gap-2 border-b border-line px-5 sm:px-6">
          <span class="text-subtle">{selection.type === 'target' ? <Icon.Activity size={15} /> : <Icon.Brain size={15} />}</span>
          <h2 class="text-[13px] font-semibold">{selection.type === 'target' ? 'Item' : 'Memory'}</h2>
          <button type="button" onClick={onClose} class="ml-auto flex h-8 w-8 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg" aria-label="Close">
            <Icon.X />
          </button>
        </header>
        <div class="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {error ? (
            <p class="m-6 rounded-lg border border-line bg-sunken p-4 text-[13px] text-muted">{error}</p>
          ) : !matches ? (
            <div class="space-y-4 p-6">
              <div class="skeleton h-5 w-20" />
              <div class="skeleton h-6 w-4/5" />
              <div class="skeleton h-16 w-full" />
              <div class="skeleton h-24 w-full" />
            </div>
          ) : data!.kind === 'target' ? (
            <TargetView viewer={viewer} detail={data!.d} actionId={selection.type === 'target' ? selection.actionId : undefined} api={api} notify={notify} reload={reload} onChanged={onChanged} />
          ) : (
            <MemoryView viewer={viewer} detail={data!.d} api={api} notify={notify} reload={reload} onChanged={onChanged} onSelect={onSelect} />
          )}
        </div>
      </div>
    </div>
  );
}
