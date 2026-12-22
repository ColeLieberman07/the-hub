import { agentColor, agentLabel } from '../lib/agents';
import { countdown, cx, useNow } from '../lib/format';
import type { OpenClaim, Selection } from '../lib/types';
import { Icon } from './Icons';
import { AgentDot, Mono, Panel, PanelHeader } from './ui';

const WARN_MS = 5 * 60_000;

export function ClaimsPanel({ claims, loading, onSelect }: { claims: OpenClaim[]; loading: boolean; onSelect: (s: Selection) => void }) {
  const now = useNow(1000);
  const live = claims.filter((c) => Date.parse(c.expires_at) > now);
  return (
    <Panel>
      <PanelHeader icon={<Icon.Lock size={15} />} title="Live holds" count={loading ? undefined : live.length} />
      {loading ? (
        <div class="space-y-3 px-5 py-4">
          <div class="skeleton h-4 w-3/4" />
          <div class="skeleton h-4 w-1/2" />
        </div>
      ) : live.length === 0 ? (
        <p class="px-5 py-4 text-[12.5px] text-subtle">No agent is working on anything right now.</p>
      ) : (
        <ul class="divide-y divide-line">
          {live.map((c) => {
            const { label, ms } = countdown(c.expires_at, now);
            const total = c.claimed_at ? Date.parse(c.expires_at) - Date.parse(c.claimed_at) : 30 * 60_000;
            const pct = Math.max(0, Math.min(100, (ms / total) * 100));
            const warn = ms < WARN_MS;
            return (
              <li key={`${c.target}#${c.step ?? ''}`}>
                <button type="button" onClick={() => onSelect({ type: 'target', target: c.target })} class="w-full px-4 py-2.5 text-left transition-colors hover:bg-hover sm:px-5">
                  <div class="flex items-center gap-2.5">
                    <AgentDot agent={c.agent} />
                    <Mono class="min-w-0 flex-1 truncate">{c.target}{c.step ? ` #${c.step}` : ''}</Mono>
                    <span class={cx('tabular font-mono text-[12px]', warn ? 'text-refused' : 'text-muted')} title={`${agentLabel(c.agent)}'s ${c.state === 'in_progress' ? 'in-progress hold' : 'claim'} expires in ${label}`}>
                      {label}
                    </span>
                  </div>
                  <div class="mt-2 h-[3px] overflow-hidden rounded-full bg-hover">
                    <div class="h-full rounded-full transition-[width] duration-1000 ease-linear" style={{ width: `${pct}%`, background: warn ? 'var(--st-refused)' : agentColor(c.agent) }} />
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
