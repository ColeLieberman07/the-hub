import { agentLabel } from '../lib/agents';
import { cx, fullDate, timeAgo, useNow } from '../lib/format';
import { isDuplicate, type Action, type Selection } from '../lib/types';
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

export function ActivityFeed({
  actions,
  loading,
  fresh,
  filtered,
  selected,
  onSelect,
}: {
  actions: Action[];
  loading: boolean;
  fresh: Set<number>;
  filtered: boolean;
  selected: Selection | null;
  onSelect: (s: Selection) => void;
}) {
  const now = useNow(15_000);
  const groups: Array<{ day: string; items: Action[] }> = [];
  for (const a of actions) {
    const day = dayLabel(a.created_at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(a);
    else groups.push({ day, items: [a] });
  }

  return (
    <Panel class="lg:max-h-[calc(100dvh-280px)] lg:min-h-[560px]">
      <PanelHeader icon={<Icon.Activity size={15} />} title="Activity" count={loading ? undefined : actions.length}>
        <span class="hidden text-[11.5px] text-subtle sm:inline">newest first</span>
      </PanelHeader>
      <div class="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <SkeletonRows rows={8} />
        ) : actions.length === 0 ? (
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
                {g.items.map((a) => (
                  <Row key={a.id} a={a} now={now} fresh={fresh.has(a.id)} selected={selected?.type === 'target' && selected.actionId === a.id} onSelect={onSelect} />
                ))}
              </ul>
            </div>
          ))
        )}
      </div>
    </Panel>
  );
}
