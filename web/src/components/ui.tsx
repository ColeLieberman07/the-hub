import type { ButtonHTMLAttributes, ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { agentColor, agentLabel } from '../lib/agents';
import { cx } from '../lib/format';
import type { Kind, Status, TargetState } from '../lib/types';
import { Icon } from './Icons';

export function AgentDot({ agent, size = 8, ring = false }: { agent: string | null | undefined; size?: number; ring?: boolean }) {
  return (
    <span
      class="inline-block shrink-0 rounded-full"
      title={agentLabel(agent)}
      style={{ width: `${size}px`, height: `${size}px`, background: agentColor(agent), boxShadow: ring ? `0 0 0 3px color-mix(in srgb, ${agentColor(agent)} 18%, transparent)` : undefined }}
    />
  );
}

export function AgentName({ agent }: { agent: string | null | undefined }) {
  return (
    <span class="inline-flex items-center gap-1.5">
      <AgentDot agent={agent} size={7} />
      <span>{agentLabel(agent)}</span>
    </span>
  );
}

const STATUS_LABEL: Record<Status | TargetState, string> = {
  claimed: 'Claimed',
  found: 'Found',
  shortlisted: 'Shortlisted',
  in_progress: 'In progress',
  dismissed: 'Dismissed',
  done: 'Done',
  failed: 'Failed',
  released: 'Released',
  refused: 'Refused',
  reopened: 'Reopened',
  expired: 'Expired',
  free: 'Free',
};

/** muted: a refused event that isn't a blocked duplicate (a repeated log, an attempt to undo done). */
export function StatusBadge({ status, muted }: { status: Status | TargetState; muted?: boolean }) {
  return (
    <span class={`badge badge-${muted ? 'muted' : status}`}>
      {status === 'refused' && <Icon.Shield size={11} stroke-width={2.25} />}
      {STATUS_LABEL[status]}
    </span>
  );
}

export function KindLabel({ kind }: { kind: Kind }) {
  return <span class="rounded border border-line px-1.5 py-px text-[10px] font-medium uppercase tracking-[0.06em] text-subtle">{kind}</span>;
}

export function Panel({ children, class: className }: { children: ComponentChildren; class?: string }) {
  return <section class={cx('flex min-h-0 flex-col rounded-xl border border-line bg-panel shadow-panel', className)}>{children}</section>;
}

export function PanelHeader({ icon, title, count, children }: { icon?: ComponentChildren; title: string; count?: number; children?: ComponentChildren }) {
  return (
    <header class="flex items-center gap-2 border-b border-line px-4 py-3 sm:px-5">
      {icon && <span class="text-subtle">{icon}</span>}
      <h2 class="text-[13px] font-semibold tracking-[-0.01em] text-fg">{title}</h2>
      {count !== undefined && <span class="tabular rounded-md bg-hover px-1.5 text-[11px] font-medium text-muted">{count}</span>}
      <div class="ml-auto flex items-center gap-2">{children}</div>
    </header>
  );
}

export function EmptyState({ icon, title, children }: { icon: ComponentChildren; title: string; children?: ComponentChildren }) {
  return (
    <div class="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div class="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-line bg-sunken text-subtle">{icon}</div>
      <p class="text-[13px] font-medium text-fg">{title}</p>
      {children && <p class="mt-1 max-w-[30ch] text-[12.5px] leading-relaxed text-muted">{children}</p>}
    </div>
  );
}

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div class="space-y-4 px-5 py-4" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} class="flex items-center gap-3">
          <div class="skeleton h-2 w-2 rounded-full" />
          <div class="skeleton h-4 w-16" />
          <div class="skeleton h-4" style={{ width: `${35 + ((i * 17) % 35)}%` }} />
          <div class="skeleton ml-auto h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> & { variant?: 'default' | 'danger' | 'ghost' | 'primary'; disabled?: boolean; type?: 'button' | 'submit' };

export function Button({ variant = 'default', class: className, children, ...rest }: ButtonProps) {
  const styles = {
    default: 'border border-line-strong bg-elev text-fg hover:bg-hover',
    ghost: 'text-muted hover:bg-hover hover:text-fg',
    danger: 'border border-transparent bg-[var(--st-failed)] text-white hover:opacity-90',
    primary: 'border border-transparent bg-accent text-white hover:opacity-90',
  }[variant];
  return (
    <button
      type="button"
      class={cx(
        'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50',
        styles,
        className as string,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Select({ value, onChange, label, options }: { value: string; onChange: (v: string) => void; label: string; options: Array<{ value: string; label: string }> }) {
  return (
    <label class="relative inline-flex items-center">
      <span class="sr-only">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange((e.target as HTMLSelectElement).value)}
        class={cx(
          'h-8 cursor-pointer appearance-none rounded-lg border bg-panel pl-3 pr-8 text-[12.5px] transition-colors hover:bg-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
          value ? 'border-accent/40 text-fg' : 'border-line text-muted',
        )}
      >
        <option value="">{label}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <Icon.Chevron size={14} class="pointer-events-none absolute right-2.5 text-subtle" />
    </label>
  );
}

export function CopyField({ label, value }: { label: string; value: string }) {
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

export function Mono({ children, class: className }: { children: ComponentChildren; class?: string }) {
  return <span class={cx('font-mono text-[12.5px] tracking-[-0.01em]', className)}>{children}</span>;
}

export function ConfirmButton({ label, confirmText, icon, onConfirm, danger = true }: { label: string; confirmText: string; icon: ComponentChildren; onConfirm: () => Promise<void>; danger?: boolean }) {
  const [stage, setStage] = useState<'idle' | 'confirm' | 'busy'>('idle');
  if (stage === 'idle') {
    return (
      <Button onClick={() => setStage('confirm')}>
        {icon}
        {label}
      </Button>
    );
  }
  return (
    <div class="fade-in flex w-full flex-col gap-2 rounded-lg border border-line-strong bg-sunken p-3">
      <p class="text-[12.5px] text-muted">{confirmText}</p>
      <div class="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => setStage('idle')} disabled={stage === 'busy'}>
          Cancel
        </Button>
        <Button
          variant={danger ? 'danger' : 'primary'}
          disabled={stage === 'busy'}
          onClick={async () => {
            setStage('busy');
            try {
              await onConfirm();
            } finally {
              setStage('idle');
            }
          }}
        >
          {stage === 'busy' ? 'Working…' : label}
        </Button>
      </div>
    </div>
  );
}
