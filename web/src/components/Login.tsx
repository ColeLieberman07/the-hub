import { useState } from 'preact/hooks';
import { ApiError, createApi } from '../lib/api';
import { Icon } from './Icons';
import { Button } from './ui';

export function Login({ onLogin, expired }: { onLogin: (key: string) => void; expired: boolean }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(expired ? 'Your session key was rejected. Sign in again.' : null);

  const submit = async (e: Event) => {
    e.preventDefault();
    const k = key.trim();
    if (!k) return;
    setBusy(true);
    setError(null);
    try {
      await createApi(k).pulse();
      onLogin(k);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'That key isn’t valid. It may have been replaced, or your access was removed.' : err instanceof ApiError ? err.message : 'Could not reach the hub.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="relative flex min-h-dvh items-center justify-center overflow-hidden px-4">
      <div
        class="pointer-events-none absolute left-1/2 top-[-20%] h-[520px] w-[820px] -translate-x-1/2 rounded-full opacity-[0.13] blur-3xl"
        style={{ background: 'radial-gradient(closest-side, var(--accent), transparent)' }}
      />
      <form onSubmit={submit} class="relative w-full max-w-[380px] rounded-2xl border border-line bg-panel p-7 shadow-panel">
        <div class="mb-6 flex items-center gap-2.5">
          <Icon.Logo size={28} />
          <div>
            <h1 class="text-[15px] font-semibold tracking-[-0.02em]">the hub</h1>
            <p class="text-[12px] text-subtle">Shared memory and action log for your agents</p>
          </div>
        </div>
        <label for="key" class="mb-1.5 block text-[12.5px] font-medium text-muted">
          Your key
        </label>
        <div class="relative">
          <Icon.Key size={15} class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
          <input
            id="key"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={key}
            onInput={(e) => setKey((e.target as HTMLInputElement).value)}
            placeholder="Dashboard key or personal key"
            class="h-10 w-full rounded-lg border border-line-strong bg-sunken pl-9 pr-3 font-mono text-[13px] text-fg placeholder:font-sans placeholder:text-subtle focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
          />
        </div>
        {error && <p class="fade-in mt-2.5 text-[12.5px] text-[var(--st-failed)]">{error}</p>}
        <Button type="submit" variant="primary" class="mt-5 h-10 w-full" disabled={busy || !key.trim()}>
          {busy ? 'Checking…' : 'Open dashboard'}
        </Button>
        <p class="mt-4 text-center text-[11.5px] leading-relaxed text-subtle">Owner: your dashboard key. Teammate: the personal key you got from your invite; if you lost it, ask the owner for a new login link. Kept in this browser only.
        </p>
      </form>
    </div>
  );
}
