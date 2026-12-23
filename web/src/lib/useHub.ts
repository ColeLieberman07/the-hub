import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, type Api } from './api';
import { setAgentColors, setPeople } from './agents';
import { localDayStart } from './format';
import type { AgentInfo, Snapshot, Viewer } from './types';

export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'paused';

const POLL_MS = 3000;

/**
 * Two-tier polling: every 3s read /pulse (one counter + agent last-seen);
 * fetch the full /snapshot only when the counter changed. Pauses while the tab
 * is hidden. Tracks which rows are new since the previous snapshot so the UI
 * can highlight them.
 */
export function useHub(api: Api, onUnauthorized: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [live, setLive] = useState<LiveState>('connecting');
  const [error, setError] = useState<ApiError | null>(null);
  const [fresh, setFresh] = useState<{ actions: Set<number>; memories: Set<string> }>({ actions: new Set(), memories: new Set() });

  const rev = useRef(-1);
  const known = useRef<{ actions: Set<number>; memories: Set<string> } | null>(null);
  const inFlight = useRef(false);

  const loadSnapshot = useCallback(async () => {
    const snap = await api.snapshot(localDayStart());
    const prev = known.current;
    if (prev) {
      setFresh({
        actions: new Set(snap.actions.filter((a) => !prev.actions.has(a.id)).map((a) => a.id)),
        memories: new Set(snap.memories.filter((m) => !prev.memories.has(m.id)).map((m) => m.id)),
      });
    }
    known.current = { actions: new Set(snap.actions.map((a) => a.id)), memories: new Set(snap.memories.map((m) => m.id)) };
    rev.current = snap.rev;
    setSnapshot(snap);
    setAgentColors(snap.agents);
    setAgents(snap.agents);
  }, [api]);

  const handleError = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) {
        onUnauthorized();
        return;
      }
      setError(e instanceof ApiError ? e : new ApiError(0, 'unknown', String(e)));
      setLive('reconnecting');
    },
    [onUnauthorized],
  );

  const tick = useCallback(async () => {
    if (document.visibilityState === 'hidden') {
      setLive('paused');
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const pulse = await api.pulse();
      setAgentColors(pulse.agents);
      setPeople(pulse.people ?? []);
      setAgents(pulse.agents);
      setViewer((v) => (v && v.me === pulse.me && v.owner === pulse.owner && v.team === pulse.team && v.events === pulse.events ? v : { me: pulse.me, owner: pulse.owner, team: pulse.team, events: pulse.events }));
      if (pulse.rev !== rev.current) await loadSnapshot();
      setLive('live');
      setError(null);
    } catch (e) {
      handleError(e);
    } finally {
      inFlight.current = false;
    }
  }, [api, loadSnapshot, handleError]);

  useEffect(() => {
    void tick();
    const id = setInterval(tick, POLL_MS);
    const onVis = () => void tick();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [tick]);

  /** Force a snapshot after a mutation from the dashboard itself. */
  const refresh = useCallback(async () => {
    try {
      await loadSnapshot();
    } catch (e) {
      handleError(e);
    }
  }, [loadSnapshot, handleError]);

  return { snapshot, agents, viewer, live, error, fresh, refresh };
}
