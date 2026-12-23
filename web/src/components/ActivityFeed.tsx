import { agentLabel } from '../lib/agents';
import { cx, fullDate, timeAgo, useNow } from '../lib/format';
import { isDuplicate, type Action, type HubEvent, type Selection, type Status } from '../lib/types';
import { Icon } from './Icons';
import { AgentDot, EmptyState, Mono, Panel, PanelHeader, SkeletonRows, StatusBadge } from './ui';

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

function refusedLead(a: Action): string {
  const who = agentLabel(a.agent);
  switch (a.block_reason) {
    case 'replay':
      return `${who} logged it again`;
    case 'final':
      return `${who} tried to undo it`;
    case 'other_contact':
      return `${who} reused this name for someone else`;
    default:
      return `Duplicate blocked: ${who} tried it too`;
  }
}

/** "blocked: already done by claude" → readable sentence with the agent's proper name. */
function refusedText(a: Action): string {
  const m = a.note?.match(/^blocked: (already done|held) by (\S+)/);
  if (!m) return a.note ?? 'Duplicate blocked';
  // The note names the agent as stored; blocked_by names it as the viewer knows it.
  const by = agentLabel(a.blocked_by ?? m[2]);
  return m[1] === 'already done' ? `Already done by ${by}` : `${by} is already working on it`;
}

function Row({ a, now, fresh, selected, onSelect }: { a: Action; now: number; fresh: boolean; selected: boolean; onSelect: (s: Selection) => void }) {
  const refused = a.status === 'refused';
  const duplicate = isDuplicate(a);
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect({ type: 'target', target: a.target, actionId: a.id })}
        class={cx(
          'group relative flex w-full items-start gap-3 px-4 py-3 text-left transition-colors sm:px-5',
          duplicate ? 'row-refused bg-refused-bg hover:brightness-110' : 'hover:bg-hover',
          fresh && 'row-new',
          selected && !duplicate && 'bg-hover',
        )}
      >
        {duplicate && <span class="absolute inset-y-0 left-0 w-[3px] bg-refused" />}
        <span class="mt-[7px]">
          <AgentDot agent={a.agent} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex min-w-0 items-center gap-2">
            <StatusBadge status={a.status} muted={refused && !duplicate} />
            <Mono class="truncate text-fg">{a.target}</Mono>
            {a.step && <Mono class="shrink-0 text-muted">#{a.step}</Mono>}
          </div>
          <div class="mt-1 flex min-w-0 items-center gap-1.5 text-[12.5px] leading-snug">
            {refused ? (
              <span class={cx('truncate', duplicate ? 'font-medium text-refused' : 'text-muted')}>
                {refusedLead(a)}. {refusedText(a)}.
              </span>
            ) : (
              <>
                <span class="shrink-0 text-muted">{agentLabel(a.agent)}</span>
                {a.note && (
                  <>
                    <span class="text-subtle">·</span>
                    <span class="truncate text-muted">{a.note}</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
        <time class="tabular mt-0.5 shrink-0 text-[11.5px] text-subtle" dateTime={a.created_at} title={fullDate(a.created_at)}>
          {timeAgo(a.created_at, now)}
        </time>
      </button>
    </li>
  );
}

/** A work item event as the row below draws it. */
const asAction = (e: HubEvent): Action => ({
  id: Number(e.source_id),
  target: e.subject ?? '',
  agent: e.agent,
  source_key: '',
  status: e.outcome as Status,
  note: e.detail,
  created_at: e.at,
  claim_expires_at: null,
  ...(e.payload.step ? { step: String(e.payload.step) } : {}),
  ...(e.payload.block_reason ? { block_reason: String(e.payload.block_reason) } : {}),
  ...(e.payload.blocked_by ? { blocked_by: String(e.payload.blocked_by) } : {}),
});

/** What clicking an event opens, if anything. */
export function selectionFor(e: HubEvent): Selection | null {
  if (e.redacted || !e.subject) return null;
  if (e.kind === 'memory') return { type: 'memory', id: e.subject };
  if (e.kind === 'item') return { type: 'target', target: e.subject, actionId: Number(e.source_id) };
  return e.subject.split(':').length === 3 ? { type: 'target', target: e.subject } : null;
}

/** Any other kind, drawn from what the server says about it, so a new kind needs nothing here. */
function EventRow({ e, now, onSelect }: { e: HubEvent; now: number; onSelect: (s: Selection) => void }) {
  const opens = selectionFor(e);
  return (
    <li>
      <button type="button" disabled={!opens} onClick={() => opens && onSelect(opens)} class="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors enabled:hover:bg-hover sm:px-5">
        <span class="mt-[7px]">
          <AgentDot agent={e.agent} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="flex min-w-0 items-center gap-2">
            <span class="badge badge-muted">
              {e.label}: {e.outcome.replaceAll('_', ' ')}
            </span>
            <Mono class="truncate text-fg">{e.subject}</Mono>
          </div>
          <div class="mt-1 flex min-w-0 items-center gap-1.5 text-[12.5px] leading-snug text-muted">
            <span class="shrink-0">{agentLabel(e.agent)}</span>
            {(e.detail || e.receipt) && <span class="truncate">· {[e.detail, e.receipt].filter(Boolean).join(' · ')}</span>}
          </div>
        </div>
        <time class="tabular mt-0.5 shrink-0 text-[11.5px] text-subtle" dateTime={e.at} title={fullDate(e.at)}>
          {timeAgo(e.at, now)}
        </time>
      </button>
    </li>
  );
}

export function ActivityFeed({
  events,
  loading,
  fresh,
  filtered,
  selected,
  onSelect,
}: {
  events: HubEvent[];
  loading: boolean;
  fresh: Set<number>;
  filtered: boolean;
  selected: Selection | null;
  onSelect: (s: Selection) => void;
}) {
  const now = useNow(15_000);
  const groups: Array<{ day: string; items: HubEvent[] }> = [];
  for (const e of events) {
    const day = dayLabel(e.at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(e);
    else groups.push({ day, items: [e] });
  }

  return (
    <Panel class="lg:max-h-[calc(100dvh-280px)] lg:min-h-[560px]">
      <PanelHeader icon={<Icon.Activity size={15} />} title="Activity" count={loading ? undefined : events.length}>
        <span class="hidden text-[11.5px] text-subtle sm:inline">newest first</span>
      </PanelHeader>
      <div class="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <SkeletonRows rows={8} />
        ) : events.length === 0 ? (
          filtered ? (
            <EmptyState icon={<Icon.Search />} title="Nothing matches these filters">
              Try clearing the search or picking a different agent or status.
            </EmptyState>
          ) : (
            <EmptyState icon={<Icon.Activity />} title="No activity yet">
              When an agent logs or claims an item, it appears here in real time.
            </EmptyState>
          )
        ) : (
          groups.map((g) => (
            <div key={g.day}>
              <div class="sticky top-0 z-10 border-b border-line bg-panel/95 px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-subtle backdrop-blur sm:px-5">{g.day}</div>
              <ul class="divide-y divide-line">
                {g.items.map((e) => {
                  if (e.kind !== 'item') return <EventRow key={e.id} e={e} now={now} onSelect={onSelect} />;
                  const a = asAction(e);
                  return <Row key={e.id} a={a} now={now} fresh={fresh.has(a.id)} selected={selected?.type === 'target' && selected.actionId === a.id} onSelect={onSelect} />;
                })}
              </ul>
            </div>
          ))
        )}
      </div>
    </Panel>
  );
}
