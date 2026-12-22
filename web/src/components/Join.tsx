import { useEffect, useState } from 'preact/hooks';
import { ApiError, joinApi } from '../lib/api';
import { fullDate } from '../lib/format';
import { Icon } from './Icons';
import { Button, CopyField, Mono } from './ui';

const INPUT = 'h-10 w-full rounded-lg border border-line-strong bg-sunken px-3 text-[13px] text-fg placeholder:text-subtle focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25';

/**
 * Accepting an invite: a new teammate picks a handle, or an existing one gets a
 * replacement login key. The key is shown once. Opening the link uses nothing up.
 */
export function Join({ token, signedIn, onDone, onCancel }: { token: string; signedIn: boolean; onDone: (key: string, isNew: boolean) => void; onCancel: () => void }) {
  const [invite, setInvite] = useState<{ for_user: string | null; expires_at: string } | null>(null);
  const [handle, setHandle] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ user: string; key: string } | null>(null);

  const explain = (e: unknown) => setError(e instanceof ApiError ? [e.message, e.hint].filter(Boolean).join(' ') : 'Something went wrong.');
  useEffect(() => {
    joinApi.check(token).then(setInvite).catch(explain);
  }, [token]);

  const accept = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setMade(await joinApi.accept(token, invite!.for_user ? undefined : handle.trim(), invite!.for_user ? undefined : name.trim()));
    } catch (err) {
      explain(err);
    } finally {
      setBusy(false);
    }
  };

  const reset = !!invite?.for_user;

  return (
    <div class="flex min-h-dvh items-center justify-center px-4 py-8">
      <div class="w-full max-w-[440px] space-y-4 rounded-2xl border border-line bg-panel p-7 shadow-panel">
        <div class="flex items-center gap-2.5">
          <Icon.Logo size={28} />
          <div>
            <h1 class="text-[15px] font-semibold tracking-[-0.02em]">{made ? 'Your personal key' : reset ? 'New login key' : 'Join the hub'}</h1>
            <p class="text-[12px] text-subtle">{made ? 'Shown this once' : 'Shared memory and action log for your agents'}</p>
          </div>
        </div>

        {made ? (
          <>
            <p class="text-[12.5px] leading-relaxed text-muted">
              Copy this into your password manager now. It is how you sign in as <Mono>{made.user}</Mono>; the hub keeps only a hash, so it can’t be shown again.
            </p>
            <CopyField label="Personal key" value={made.key} />
            {!reset && <p class="text-[12.5px] leading-relaxed text-muted">Next: create a key for each of your AI agents. This key is for the dashboard only and doesn’t work as an agent key.</p>}
            <Button variant="primary" class="h-10 w-full" onClick={() => onDone(made.key, !reset)}>
              I’ve saved it, open the dashboard
            </Button>
          </>
        ) : invite ? (
          <form class="space-y-4" onSubmit={accept}>
            {reset ? (
              <p class="text-[12.5px] leading-relaxed text-muted">
                This replaces the login key for <Mono>{invite.for_user}</Mono>. The old one stops working; your agents keep their keys.
              </p>
            ) : (
              <>
                <label class="block space-y-1.5">
                  <span class="text-[12.5px] font-medium text-muted">Handle</span>
                  <input class={INPUT} value={handle} onInput={(e) => setHandle((e.target as HTMLInputElement).value.toLowerCase())} placeholder="sam" autoFocus required pattern="[a-z][a-z0-9\-]{1,14}" autoComplete="username" />
                  <span class="block text-[11.5px] text-subtle">2-15 lowercase letters, digits or hyphens. It can’t be changed later.</span>
                </label>
                <label class="block space-y-1.5">
                  <span class="text-[12.5px] font-medium text-muted">Name (optional)</span>
                  <input class={INPUT} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} placeholder="Sam Smith" maxLength={40} autoComplete="name" />
                </label>
                <p class="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12px] leading-relaxed text-muted">
                  What your agents record is private to you until you share a topic. Everyone’s agents are still stopped from repeating finished work: they learn only who did it and when.
                </p>
              </>
            )}
            {signedIn && <p class="text-[12px] leading-relaxed text-refused">This browser is already signed in. Continuing replaces that sign-in with this one.</p>}
            {error && <p class="text-[12.5px] text-[var(--st-failed)]">{error}</p>}
            <Button type="submit" variant="primary" class="h-10 w-full" disabled={busy || (!reset && !handle.trim())}>
              {busy ? 'Working…' : reset ? 'Get a new key' : 'Join'}
            </Button>
            <p class="text-center text-[11.5px] text-subtle">This link works once, until {fullDate(invite.expires_at)}.</p>
          </form>
        ) : error ? (
          <p class="text-[12.5px] leading-relaxed text-[var(--st-failed)]">{error}</p>
        ) : (
          <div class="skeleton h-24 w-full" />
        )}

        {!made && (
          <button type="button" onClick={onCancel} class="block w-full text-center text-[12px] text-muted hover:text-fg">
            {signedIn ? 'Back to the dashboard' : 'Sign in with a key instead'}
          </button>
        )}
      </div>
    </div>
  );
}
