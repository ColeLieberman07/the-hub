import { useCallback, useEffect, useState } from 'preact/hooks';
import { personName } from '../lib/agents';
import { ApiError, type Api } from '../lib/api';
import { cx, fullDate, timeAgo, useNow } from '../lib/format';
import type { TeamState } from '../lib/types';
import { Icon } from './Icons';
import { Button, ConfirmButton, CopyField, EmptyState, Mono, Panel, PanelHeader, Select, SkeletonRows } from './ui';

type Notify = (kind: 'ok' | 'error', text: string) => void;
type Run = (fn: () => Promise<unknown>, done?: string) => Promise<void>;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function Sharing({ data, api, run }: { data: TeamState; api: Api; run: Run }) {
  return (
    <Panel>
      <PanelHeader icon={<Icon.Lock size={15} />} title="What you share" count={data.topics.filter((t) => t.shared).length} />
      <p class="border-b border-line px-4 py-3 text-[12.5px] leading-relaxed text-muted sm:px-5">
        Your work is private until you share its topic. Sharing lets everyone on this hub read your items, notes, receipts, links, contacts and facts in it, including past ones. Items without a topic always stay private.
      </p>
      {data.topics.length === 0 ? (
        <EmptyState icon={<Icon.Lock size={16} />} title="No topics yet">
          Topics show up here once your agents record something.
        </EmptyState>
      ) : (
        <ul class="divide-y divide-line">
          {data.topics.map((t) => (
            <li key={t.topic} class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5">
              <Mono class="min-w-0 truncate">{t.topic}</Mono>
              <span class={cx('badge', t.shared ? 'badge-done' : 'badge-muted')}>{t.shared ? 'Shared' : 'Private'}</span>
              <span class="text-[12px] text-subtle">
                {count(t.items, 'item')}, {count(t.facts, 'fact')}
              </span>
              <span class="ml-auto flex justify-end has-[p]:basis-full">
                {t.shared ? (
                  <Button onClick={() => run(() => api.shareTopic(t.topic, false), `${t.topic} is private again`)}>Stop sharing</Button>
                ) : (
                  <ConfirmButton
                    label="Share"
                    icon={<Icon.Unlock size={14} />}
                    danger={false}
                    confirmText={`Share "${t.topic}"? Everyone on this hub, including people who join later, can read what you have in it now and anything added while it's shared, including notes, receipts and contacts. You can stop later, but not take back what they've already seen.`}
                    onConfirm={() => run(() => api.shareTopic(t.topic, true), `${t.topic} is now shared`)}
                  />
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function NameForm({ current, api, run }: { current: string; api: Api; run: Run }) {
  const [name, setName] = useState(current);
  return (
    <form
      class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3 sm:px-5"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => api.setName(name.trim()), 'Name saved');
      }}
    >
      <label class="text-[12.5px] text-muted" for="display-name">
        Your name
      </label>
      <input
        id="display-name"
        value={name}
        maxLength={40}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        class="h-8 min-w-0 flex-1 rounded-lg border border-line bg-panel px-3 text-[12.5px] text-fg focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/20 sm:max-w-[240px]"
      />
      <Button type="submit" disabled={!name.trim() || name.trim() === current}>
        Save
      </Button>
    </form>
  );
}

type Link = { url: string; forUser?: string; expires_at: string };

/** A new invite or login link, shown once, next to the button that made it. */
function LinkReveal({ link, onDone }: { link: Link; onDone: () => void }) {
  return (
    <div class="fade-in space-y-2 rounded-lg border border-line-strong bg-sunken p-3">
      <CopyField label={link.forUser ? `New login link for ${personName(link.forUser)}` : 'Invite link'} value={link.url} />
      <p class="text-[12px] text-muted">Send it privately: anyone with it can {link.forUser ? 'sign in as them' : 'join'}. Works once, until {fullDate(link.expires_at)}. Not shown again.</p>
      <div class="flex justify-end">
        <Button variant="ghost" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

export function TeamView({ api, notify, rev }: { api: Api; notify: Notify; rev: number }) {
  const now = useNow(30_000);
  const [data, setData] = useState<TeamState | null>(null);
  const [hours, setHours] = useState('72');
  const [link, setLink] = useState<Link | null>(null);

  const load = useCallback(() => {
    api.team().then(setData).catch((e) => notify('error', (e as Error).message));
  }, [api, notify]);
  useEffect(load, [load, rev]);

  const run: Run = async (fn, done) => {
    try {
      await fn();
      if (done) notify('ok', done);
      load();
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Something went wrong.');
    }
  };
  const invite = (forUser?: string) =>
    run(async () => {
      const made = await api.createInvite(Number(hours) || 72, forUser);
      setLink({ url: made.link, forUser, expires_at: made.expires_at });
    });

  if (!data) {
    return (
      <Panel>
        <SkeletonRows rows={5} />
      </Panel>
    );
  }
  const self = data.people.find((p) => p.id === data.me);

  return (
    <div class="grid grid-cols-1 gap-6 lg:grid-cols-2 lg:items-start">
      <div class="space-y-6">
        <Panel>
          <PanelHeader icon={<Icon.Key size={15} />} title="People" count={data.people.filter((p) => p.status === 'active').length} />
          {self && <NameForm key={self.name} current={self.name} api={api} run={run} />}
          <ul class="divide-y divide-line">
            {data.people.map((p) => {
              const shared = data.shares.filter((s) => s.user === p.id).map((s) => s.topic);
              const removed = p.status === 'removed';
              return (
                <li key={p.id} class={cx('space-y-2 px-4 py-3 sm:px-5', removed && 'opacity-60')}>
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-[13.5px] font-semibold">{p.name}</span>
                    <Mono class="text-subtle">{p.id}</Mono>
                    {p.role === 'owner' && <span class="badge badge-claimed">Owner</span>}
                    {removed && <span class="badge badge-failed">Removed</span>}
                    {p.id === data.me && <span class="text-[12px] text-subtle">you</span>}
                  </div>
                  <p class="text-[12px] text-muted">{shared.length ? `Shares: ${shared.join(', ')}` : 'Shares nothing yet'}</p>
                  {data.owner && p.role === 'member' && !removed && (
                    <div class="flex flex-wrap gap-2">
                      <Button onClick={() => invite(p.id)}>
                        <Icon.Key size={14} />
                        New login link
                      </Button>
                      <ConfirmButton
                        label="Remove"
                        icon={<Icon.X size={14} />}
                        confirmText={`Remove ${p.name}? Their login and agent keys stop working at once. Their work stays, so it isn't repeated, and the handle "${p.id}" can't be used again.`}
                        onConfirm={() => run(() => api.removePerson(p.id), `${p.name} removed`)}
                      />
                    </div>
                  )}
                  {link?.forUser === p.id && !removed && <LinkReveal link={link} onDone={() => setLink(null)} />}
                </li>
              );
            })}
          </ul>
        </Panel>

        {data.owner && (
          <Panel>
            <PanelHeader icon={<Icon.ArrowRight size={15} />} title="Invites" count={data.invites.filter((i) => i.state === 'open').length} />
            <div class="space-y-3 border-b border-line px-4 py-4 sm:px-5">
              <div class="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={() => invite()}>
                  Create invite link
                </Button>
                <Select
                  label="Expires in 3 days"
                  value={hours === '72' ? '' : hours}
                  onChange={(v) => setHours(v || '72')}
                  options={[
                    { value: '1', label: 'Expires in 1 hour' },
                    { value: '24', label: 'Expires in 1 day' },
                    { value: '168', label: 'Expires in 7 days' },
                  ]}
                />
              </div>
              {link && !link.forUser && <LinkReveal link={link} onDone={() => setLink(null)} />}
            </div>
            {data.invites.length === 0 ? (
              <p class="px-4 py-3 text-[12.5px] text-subtle sm:px-5">No invites yet.</p>
            ) : (
              <ul class="divide-y divide-line">
                {data.invites.map((i) => (
                  <li key={i.id} class="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[12.5px] sm:px-5">
                    <span class={cx('badge', i.state === 'open' ? 'badge-claimed' : i.state === 'used' ? 'badge-done' : 'badge-muted')}>{i.state}</span>
                    <span class="text-muted">{i.for_user ? `login link for ${personName(i.for_user)}` : i.used_by ? `joined as ${i.used_by}` : 'new teammate'}</span>
                    <span class="text-subtle">
                      {i.state === 'open' ? `expires ${fullDate(i.expires_at)}` : `made ${timeAgo(i.created_at, now)}`}
                    </span>
                    {i.state === 'open' && (
                      <Button variant="ghost" class="ml-auto" onClick={() => run(() => api.revokeInvite(i.id), 'Invite revoked')}>
                        Revoke
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        )}
      </div>

      <Sharing data={data} api={api} run={run} />
    </div>
  );
}
