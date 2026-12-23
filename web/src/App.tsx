import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ActivityFeed } from './components/ActivityFeed';
import { AgentsView } from './components/AgentsView';
import { AuditView } from './components/AuditView';
import { ConnectionsView } from './components/ConnectionsView';
import { ClaimsPanel } from './components/ClaimsPanel';
import { Drawer } from './components/Drawer';
import { Icon } from './components/Icons';
import { Join } from './components/Join';
import { Login } from './components/Login';
import { MemoryPanel } from './components/MemoryPanel';
import { Stats } from './components/Stats';
import { SummaryCard } from './components/SummaryCard';
import { TeamView } from './components/TeamView';
import { TopBar } from './components/TopBar';
import { Select } from './components/ui';
import { agentLabel, personName, sortAgents } from './lib/agents';
import { createApi, savedKey, type Api } from './lib/api';
import { cx } from './lib/format';
import { inviteToken } from './lib/invite';
import type { Selection, Status, Viewer } from './lib/types';
import { useHub } from './lib/useHub';

type Theme = 'dark' | 'light';

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.classList.contains('dark') ? 'dark' : 'light'));
  const toggle = useCallback(() => {
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      document.documentElement.classList.toggle('dark', next === 'dark');
      try {
        localStorage.setItem('hub.theme', next);
      } catch {
        /* private mode */
      }
      return next;
    });
  }, []);
  return [theme, toggle];
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

type Tab = 'overview' | 'audit' | 'agents' | 'team' | 'connections';
const TABS: Array<{ id: Tab; label: string; about: string }> = [
  { id: 'overview', label: 'Overview', about: 'What your agents know, and what they’ve done, in one place.' },
  { id: 'audit', label: 'Audit', about: 'Every change on this hub: who, what and when. Filter it or take it with you.' },
  { id: 'agents', label: 'Agents', about: 'Every platform you’ve connected to the hub, with its key and what it has contributed.' },
  { id: 'team', label: 'Team', about: 'Who is on this hub, and which of your topics they can see.' },
  { id: 'connections', label: 'Connections', about: 'Your CRM, and the email accounts the hub reads (read-only) for application updates, deadlines, bookings and receipts.' },
];
/** Team needs migration 0009, audit 0010; email belongs to the owner. */
const tabsFor = (v: Viewer | null) => TABS.filter((t) => (t.id === 'team' ? v?.team : t.id === 'audit' ? v?.events : t.id === 'connections' ? v?.owner : true));
const tabFromHash = (): Tab => (TABS.some((t) => `#${t.id}` === location.hash) ? (location.hash.slice(1) as Tab) : 'overview');

function useTab(): [Tab, (t: Tab) => void] {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  useEffect(() => {
    const on = () => setTab(tabFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [tab, (t) => (location.hash = t === 'overview' ? '' : t)];
}

function Tabs({ tabs, tab, onTab }: { tabs: typeof TABS; tab: Tab; onTab: (t: Tab) => void }) {
  return (
    <nav class="flex gap-1 border-b border-line" aria-label="Sections">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          aria-current={tab === t.id ? 'page' : undefined}
          onClick={() => onTab(t.id)}
          class={cx('-mb-px border-b-2 px-3 pb-2.5 pt-1 text-[13px] font-medium transition-colors', tab === t.id ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg')}
        >
          {t.label}
        </button>
      ))}
    </nav>
  );
}

const STATUSES: Status[] = ['found', 'shortlisted', 'in_progress', 'claimed', 'done', 'failed', 'dismissed', 'released', 'refused', 'reopened'];

function Dashboard({ api, onLogout, theme, onTheme }: { api: Api; onLogout: (expired: boolean) => void; theme: Theme; onTheme: () => void }) {
  const onUnauthorized = useCallback(() => onLogout(true), [onLogout]);
  const { snapshot, agents, viewer: who, live, error, fresh, refresh } = useHub(api, onUnauthorized);
  // Until the first pulse: assume the least.
  const viewer: Viewer = who ?? { me: '', owner: false, team: false, events: false };
  const [q, setQ] = useState('');
  const [agent, setAgent] = useState('');
  const [topic, setTopic] = useState('');
  const [status, setStatus] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [meaning, setMeaning] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<{ kind: 'ok' | 'error'; text: string; id: number } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [hashTab, setTab] = useTab();
  const tabs = tabsFor(who);
  const current = tabs.find((t) => t.id === hashTab) ?? TABS[0]!;
  const tab = current.id;
  const debouncedQ = useDebounced(q.trim(), 300);

  // "/" focuses search, like Linear/GitHub.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Meaning-based memory search on the server, merged with the instant local filter.
  useEffect(() => {
    if (debouncedQ.length < 3) {
      setMeaning(new Set());
      return;
    }
    let cancelled = false;
    api
      .search(debouncedQ)
      .then((r) => !cancelled && setMeaning(new Set(r.hits.filter((h) => h.match !== 'keyword').map((h) => h.id))))
      .catch(() => !cancelled && setMeaning(new Set()));
    return () => {
      cancelled = true;
    };
  }, [debouncedQ, api]);

  const notify = useCallback((kind: 'ok' | 'error', text: string) => setToast({ kind, text, id: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(id);
  }, [toast]);

  const needle = q.trim().toLowerCase();
  const filtered = Boolean(needle || agent || topic || status);

  const view = useMemo(() => {
    if (!snapshot) return null;
    const events = snapshot.events.filter(
      (e) =>
        (!agent || e.agent === agent) &&
        (!status || e.outcome === status) &&
        (!needle || (e.subject ?? '').includes(needle) || (e.detail ?? '').toLowerCase().includes(needle) || agentLabel(e.agent).toLowerCase().includes(needle)),
    );
    const memories = snapshot.memories.filter(
      (m) =>
        (showHistory || m.active) &&
        (!agent || m.source_agent === agent) &&
        (!topic || m.topic === topic) &&
        (!needle || m.fact.toLowerCase().includes(needle) || m.topic.includes(needle) || m.kind === needle || meaning.has(m.id)),
    );
    const claims = snapshot.claims.filter((c) => (!agent || c.agent === agent) && (!needle || c.target.includes(needle)));
    const topics = [...new Set(snapshot.memories.filter((m) => m.active).map((m) => m.topic))].sort();
    const meaningOnly = new Set([...meaning].filter((id) => {
      const m = snapshot.memories.find((x) => x.id === id);
      return m && !m.fact.toLowerCase().includes(needle);
    }));
    return { events, memories, claims, topics, meaningOnly };
  }, [snapshot, agent, status, topic, needle, showHistory, meaning]);

  const loading = !snapshot;
  // Teammates' agents appear only through what they shared, so take those from the data.
  const seenAgents = new Set([...agents.map((a) => a.agent), ...(snapshot?.events ?? []).map((e) => e.agent), ...(snapshot?.memories ?? []).map((m) => m.source_agent)]);
  const agentOptions = sortAgents([...seenAgents].filter((a) => a !== 'dashboard' && !a.endsWith('/dashboard')).map((agent) => ({ agent }))).map((a) => ({ value: a.agent, label: agentLabel(a.agent) }));

  return (
    <div class="min-h-dvh">
      <TopBar agents={agents} live={live} theme={theme} onTheme={onTheme} onLogout={() => onLogout(false)} who={viewer.team ? personName(viewer.me) : undefined} />

      <main class="mx-auto max-w-[1400px] space-y-6 px-4 pb-16 pt-6 sm:px-6 sm:pt-8">
        <div class="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 class="text-[20px] font-semibold tracking-[-0.025em]">{current.label}</h1>
            <p class="mt-0.5 text-[13px] text-muted">{current.about}</p>
          </div>
          {error && live === 'reconnecting' && <p class="text-[12px] text-refused">Connection issue: {error.message} Retrying…</p>}
        </div>

        <Tabs tabs={tabs} tab={tab} onTab={setTab} />

        {tab === 'audit' ? (
          <AuditView api={api} viewer={viewer} notify={notify} rev={snapshot?.rev ?? 0} agents={agentOptions} onSelect={setSelection} />
        ) : tab === 'agents' ? (
          <AgentsView api={api} notify={notify} rev={snapshot?.rev ?? 0} />
        ) : tab === 'team' ? (
          <TeamView api={api} notify={notify} rev={snapshot?.rev ?? 0} />
        ) : tab === 'connections' ? (
          <ConnectionsView api={api} notify={notify} rev={snapshot?.rev ?? 0} />
        ) : (
        <>

        <Stats stats={snapshot ? { ...snapshot.stats, open_claims: view!.claims.filter((c) => Date.parse(c.expires_at) > Date.now()).length } : null} />

        <div class="flex flex-wrap items-center gap-2">
          <div class="relative min-w-[220px] flex-1 sm:max-w-[360px]">
            <Icon.Search size={15} class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
            <input
              ref={searchRef}
              value={q}
              onInput={(e) => setQ((e.target as HTMLInputElement).value)}
              placeholder="Search items, notes and memory…"
              aria-label="Search"
              class="h-8 w-full rounded-lg border border-line bg-panel pl-9 pr-9 text-[12.5px] text-fg placeholder:text-subtle focus:border-accent/50 focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
            <kbd class="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-line px-1.5 font-mono text-[10.5px] text-subtle sm:block">/</kbd>
          </div>
          <Select label="All agents" value={agent} onChange={setAgent} options={agentOptions} />
          <Select label="All topics" value={topic} onChange={setTopic} options={(view?.topics ?? []).map((t) => ({ value: t, label: t }))} />
          <Select label="All statuses" value={status} onChange={setStatus} options={STATUSES.map((s) => ({ value: s, label: (s[0]!.toUpperCase() + s.slice(1)).replace('_', ' ') }))} />
          {filtered && (
            <button
              type="button"
              onClick={() => {
                setQ('');
                setAgent('');
                setTopic('');
                setStatus('');
              }}
              class="h-8 rounded-lg px-2.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg"
            >
              Clear
            </button>
          )}
        </div>

        {viewer.events && <SummaryCard api={api} owner={viewer.owner} notify={notify} rev={snapshot?.rev ?? 0} />}

        <div class="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div class="lg:col-span-7">
            <ActivityFeed events={view?.events ?? []} loading={loading} fresh={fresh.actions} filtered={filtered} selected={selection} onSelect={setSelection} />
          </div>
          <div class="flex flex-col gap-6 lg:col-span-5 lg:max-h-[calc(100dvh-280px)] lg:min-h-[560px]">
            <ClaimsPanel claims={view?.claims ?? []} loading={loading} onSelect={setSelection} />
            <MemoryPanel
              memories={view?.memories ?? []}
              loading={loading}
              showHistory={showHistory}
              onToggleHistory={() => setShowHistory((s) => !s)}
              fresh={fresh.memories}
              meaningIds={view?.meaningOnly ?? new Set()}
              filtered={filtered}
              onSelect={setSelection}
            />
          </div>
        </div>
        </>
        )}
      </main>

      <Drawer selection={selection} viewer={viewer} api={api} onClose={() => setSelection(null)} onSelect={setSelection} onChanged={refresh} notify={notify} />

      {toast && (
        <div key={toast.id} class="fade-in fixed bottom-5 left-1/2 z-50 -translate-x-1/2 sm:left-auto sm:right-5 sm:translate-x-0">
          <div class={cx('flex items-center gap-2 rounded-lg border bg-elev px-3.5 py-2.5 text-[12.5px] shadow-panel', toast.kind === 'ok' ? 'border-line-strong text-fg' : 'border-[var(--st-failed)]/40 text-[var(--st-failed)]')}>
            <span class="h-1.5 w-1.5 rounded-full" style={{ background: toast.kind === 'ok' ? 'var(--st-done)' : 'var(--st-failed)' }} />
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  const [key, setKey] = useState<string | null>(() => savedKey.get());
  const [expired, setExpired] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const api = useMemo(() => (key ? createApi(key) : null), [key]);
  const [invite, setInvite] = useState(() => inviteToken(location.hash));
  useEffect(() => {
    const on = () => setInvite(inviteToken(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const logout = useCallback((wasExpired: boolean) => {
    savedKey.clear();
    setExpired(wasExpired);
    setKey(null);
  }, []);

  /** Drop the token from the address bar once we're done with it. */
  const leaveInvite = (tab: string) => {
    history.replaceState(null, '', location.pathname + tab);
    setInvite(null);
  };

  if (invite) {
    return (
      <Join
        key={invite}
        token={invite}
        signedIn={!!key}
        onCancel={() => leaveInvite('')}
        onDone={(k, isNew) => {
          savedKey.set(k);
          setExpired(false);
          setKey(k);
          leaveInvite(isNew ? '#agents' : '');
        }}
      />
    );
  }
  if (!api) {
    return (
      <Login
        expired={expired}
        onLogin={(k) => {
          savedKey.set(k);
          setExpired(false);
          setKey(k);
        }}
      />
    );
  }
  return <Dashboard api={api} onLogout={logout} theme={theme} onTheme={toggleTheme} />;
}
