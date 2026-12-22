import { agentColor, agentLabel, sortAgents } from '../lib/agents';
import { cx, timeAgo, useNow } from '../lib/format';
import type { AgentInfo } from '../lib/types';
import type { LiveState } from '../lib/useHub';
import { Icon } from './Icons';

const LIVE_COPY: Record<LiveState, { label: string; color: string; pulse: boolean }> = {
  live: { label: 'Live', color: 'var(--st-done)', pulse: true },
  connecting: { label: 'Connecting', color: 'var(--subtle)', pulse: false },
  reconnecting: { label: 'Reconnecting', color: 'var(--st-refused)', pulse: false },
  paused: { label: 'Paused', color: 'var(--subtle)', pulse: false },
};

const DAY = 86_400_000;

function AgentChip({ a, now }: { a: AgentInfo; now: number }) {
  const seen = a.last_seen_at ? Date.parse(a.last_seen_at) : null;
  const idle = !seen || now - seen > DAY;
  const recent = seen !== null && now - seen < 60_000;
  const color = agentColor(a.agent);
  return (
    <div
      class={cx('flex h-7 shrink-0 items-center gap-2 rounded-full border border-line bg-panel pl-2 pr-3 text-[12px] transition-opacity', idle && 'opacity-55')}
      title={a.last_seen_at ? `${agentLabel(a.agent)} last called ${a.last_tool ?? 'the hub'} ${timeAgo(a.last_seen_at, now)}` : `${agentLabel(a.agent)} hasn't connected yet`}
    >
      <span class={cx('h-2 w-2 rounded-full', recent && 'live-dot')} style={{ background: color, color }} />
      <span class="font-medium text-fg">{agentLabel(a.agent)}</span>
      <span class="tabular text-subtle">{a.last_seen_at ? timeAgo(a.last_seen_at, now) : 'not connected'}</span>
    </div>
  );
}

export function TopBar({ agents, live, theme, onTheme, onLogout, who }: { agents: AgentInfo[]; live: LiveState; theme: 'dark' | 'light'; onTheme: () => void; onLogout: () => void; who?: string }) {
  const now = useNow(5000);
  const status = LIVE_COPY[live];
  const visible = sortAgents(agents.filter((a) => a.agent !== 'dashboard'));
  return (
    <header class="sticky top-0 z-30 border-b border-line bg-bg/80 backdrop-blur-md">
      <div class="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:h-14 sm:flex-nowrap sm:py-0 sm:px-6">
        <div class="flex shrink-0 items-center gap-2.5">
          <Icon.Logo />
          <span class="text-[14px] font-semibold tracking-[-0.02em]">the hub</span>
          <span class="hidden rounded-md border border-line px-1.5 py-px text-[10.5px] font-medium text-subtle sm:inline">beta</span>
        </div>

        <div class="flex shrink-0 items-center gap-1.5 text-[12px] text-muted" role="status" aria-live="polite">
          <span class={cx('h-1.5 w-1.5 rounded-full', status.pulse && 'live-dot')} style={{ background: status.color, color: status.color }} />
          {status.label}
        </div>

        {/* On phones the chips get their own scrollable row; ml-auto (not justify-end) keeps the first chip reachable when it overflows. */}
        <div class="scroll-thin order-last -mx-1 min-w-0 basis-full overflow-x-auto px-1 py-0.5 sm:order-none sm:flex-1 sm:basis-auto">
          <div class="flex w-max gap-2 sm:ml-auto">
            {visible.map((a) => (
              <AgentChip key={a.agent} a={a} now={now} />
            ))}
          </div>
        </div>

        <div class="ml-auto flex shrink-0 items-center gap-1 border-l border-line pl-3 sm:ml-0">
          {who && (
            <span class="mr-1 max-w-[140px] truncate text-[12px] font-medium text-muted" title="Signed in as">
              {who}
            </span>
          )}
          <button class="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg" onClick={onTheme} title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`} aria-label="Toggle theme">
            {theme === 'dark' ? <Icon.Sun /> : <Icon.Moon />}
          </button>
          <button class="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg" onClick={onLogout} title="Sign out" aria-label="Sign out">
            <Icon.LogOut />
          </button>
        </div>
      </div>
    </header>
  );
}
