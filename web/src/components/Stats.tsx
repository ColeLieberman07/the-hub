import type { ComponentChildren } from 'preact';
import { cx } from '../lib/format';
import { Icon } from './Icons';

function Stat({ label, value, sub, icon, highlight }: { label: string; value: number | null; sub?: string; icon: ComponentChildren; highlight?: boolean }) {
  return (
    <div
      class={cx(
        'relative overflow-hidden rounded-xl border bg-panel px-4 py-3.5 shadow-panel transition-colors sm:px-5 sm:py-4',
        highlight ? 'border-[color-mix(in_srgb,var(--st-refused)_35%,transparent)]' : 'border-line',
      )}
    >
      {highlight && <div class="pointer-events-none absolute inset-0 bg-refused-bg opacity-60" />}
      <div class="relative flex items-center gap-1.5 text-[12px] font-medium text-muted">
        <span class={highlight ? 'text-refused' : 'text-subtle'}>{icon}</span>
        {label}
      </div>
      <div class="relative mt-2 flex items-baseline gap-2">
        {value === null ? (
          <div class="skeleton h-7 w-12" />
        ) : (
          <span class={cx('tabular text-[26px] font-semibold leading-none tracking-[-0.03em]', highlight && 'text-refused')}>{value.toLocaleString()}</span>
        )}
        {sub && <span class="text-[11.5px] text-subtle">{sub}</span>}
      </div>
    </div>
  );
}

export function Stats({ stats }: { stats: { memories: number; actions_today: number; open_claims: number; duplicates_blocked: number; duplicates_blocked_today: number } | null }) {
  return (
    <div class="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
      <Stat label="Memories stored" value={stats?.memories ?? null} sub="active facts" icon={<Icon.Brain size={14} />} />
      <Stat label="Actions today" value={stats?.actions_today ?? null} sub="events" icon={<Icon.Activity size={14} />} />
      <Stat label="Live holds" value={stats?.open_claims ?? null} sub="claimed or in progress" icon={<Icon.Lock size={14} />} />
      <Stat
        label="Duplicates blocked"
        value={stats?.duplicates_blocked ?? null}
        sub={stats ? `${stats.duplicates_blocked_today} today` : undefined}
        icon={<Icon.Shield size={14} />}
        highlight={(stats?.duplicates_blocked ?? 0) > 0}
      />
    </div>
  );
}
