import { agentLabel } from '../lib/agents';
import { cx, fullDate, timeAgo, useNow } from '../lib/format';
import type { Memory, Selection } from '../lib/types';
import { Icon } from './Icons';
import { AgentDot, EmptyState, KindLabel, Mono, Panel, PanelHeader, SkeletonRows } from './ui';

function MemoryCard({ m, now, fresh, meaning, onSelect }: { m: Memory; now: number; fresh: boolean; meaning: boolean; onSelect: (s: Selection) => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect({ type: 'memory', id: m.id })}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect({ type: 'memory', id: m.id })}
      class={cx(
        'group cursor-pointer rounded-lg border border-line bg-elev px-3.5 py-3 transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-accent',
        !m.active && 'border-dashed bg-transparent',
        fresh && 'row-new',
      )}
    >
      <div class="flex items-start gap-2">
        <p class={cx('flex-1 text-[13px] leading-[1.5]', m.active ? 'text-fg' : 'text-subtle line-through decoration-subtle/50')}>{m.fact}</p>
        <KindLabel kind={m.kind} />
      </div>
      <div class="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-subtle">
        <span class="inline-flex items-center gap-1.5 text-muted">
          <AgentDot agent={m.source_agent} size={6} />
          {agentLabel(m.source_agent)}
        </span>
        <span>·</span>
        <time dateTime={m.created_at} title={fullDate(m.created_at)}>
          {timeAgo(m.created_at, now)}
        </time>
        {meaning && (
          <span class="inline-flex items-center gap-1 text-accent" title="Matched by meaning, not keywords">
            <Icon.Sparkle size={11} /> meaning match
          </span>
        )}
        {!m.active && m.replaced_by && (
          <button
            type="button"
            class="ml-auto inline-flex items-center gap-1 rounded px-1 text-accent hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              onSelect({ type: 'memory', id: m.replaced_by! });
            }}
          >
            replaced by <Mono class="text-[11px]">{m.replaced_by}</Mono>
            <Icon.ArrowRight size={11} />
          </button>
        )}
        {!m.active && !m.replaced_by && <span class="ml-auto italic">forgotten</span>}
      </div>
    </div>
  );
}

export function MemoryPanel({
  memories,
  loading,
  showHistory,
  onToggleHistory,
  fresh,
  meaningIds,
  filtered,
  onSelect,
}: {
  memories: Memory[];
  loading: boolean;
  showHistory: boolean;
  onToggleHistory: () => void;
  fresh: Set<string>;
  meaningIds: Set<string>;
  filtered: boolean;
  onSelect: (s: Selection) => void;
}) {
  const now = useNow(30_000);
  const groups = new Map<string, Memory[]>();
  for (const m of memories) groups.set(m.topic, [...(groups.get(m.topic) ?? []), m]);
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const activeCount = memories.filter((m) => m.active).length;

  return (
    <Panel class="lg:min-h-0 lg:flex-1">
      <PanelHeader icon={<Icon.Brain size={15} />} title="Memory" count={loading ? undefined : activeCount}>
        <button
          type="button"
          role="switch"
          aria-checked={showHistory}
          onClick={onToggleHistory}
          class="inline-flex items-center gap-2 rounded-md px-1.5 py-1 text-[12px] text-muted transition-colors hover:text-fg"
        >
          <Icon.History size={13} />
          History
          <span class={cx('relative h-4 w-7 rounded-full transition-colors', showHistory ? 'bg-accent' : 'bg-line-strong')}>
            <span class={cx('absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all', showHistory ? 'left-3.5' : 'left-0.5')} />
          </span>
        </button>
      </PanelHeader>
      <div class="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {loading ? (
          <SkeletonRows rows={5} />
        ) : sorted.length === 0 ? (
          filtered ? (
            <EmptyState icon={<Icon.Search />} title="No matching facts">
              Nothing in memory matches these filters.
            </EmptyState>
          ) : (
            <EmptyState icon={<Icon.Brain />} title="Memory is empty">
              Facts appear here when an agent calls remember: preferences, decisions, deadlines and contacts.
            </EmptyState>
          )
        ) : (
          <div class="space-y-6">
            {sorted.map(([topic, items]) => (
              <section key={topic}>
                <h3 class="mb-2 flex items-center gap-2 text-[11.5px] font-medium text-muted">
                  <Mono class="text-[11.5px] text-muted">{topic}</Mono>
                  <span class="tabular text-subtle">{items.filter((m) => m.active).length}</span>
                </h3>
                <div class="space-y-2">
                  {items.map((m) => (
                    <MemoryCard key={m.id} m={m} now={now} fresh={fresh.has(m.id)} meaning={meaningIds.has(m.id)} onSelect={onSelect} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}
