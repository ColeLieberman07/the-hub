import type { EmailState, EmailSync, ManagedAgent, MemoryDetail, NewKey, Pulse, Snapshot, TargetDetail } from './types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(key: string) {
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`/api/admin${path}`, {
        ...init,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      });
    } catch {
      throw new ApiError(0, 'network', 'Can’t reach the hub. Check your connection.');
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: { code: string; message: string; hint?: string } } | null;
    if (!res.ok || !body?.ok) {
      throw new ApiError(res.status, body?.error?.code ?? 'http_error', body?.error?.message ?? `Request failed (${res.status})`, body?.error?.hint);
    }
    return body as T;
  }

  const enc = encodeURIComponent;
  return {
    pulse: () => request<Pulse>('/pulse'),
    snapshot: (dayStart: number) => request<Snapshot>(`/snapshot?day_start=${dayStart}`),
    target: (target: string) => request<TargetDetail>(`/target/${enc(target)}`),
    memory: (id: string) => request<MemoryDetail>(`/memory/${enc(id)}`),
    search: (q: string) => request<{ mode: string; hits: Array<{ id: string; match: 'keyword' | 'meaning' | 'both' }> }>(`/search?q=${enc(q)}`),
    forget: (id: string) => request(`/memory/${enc(id)}/forget`, { method: 'POST' }),
    release: (target: string, step?: string) => request(`/target/${enc(target)}/release`, { method: 'POST', body: JSON.stringify({ step }) }),
    reopen: (target: string, step?: string) => request(`/target/${enc(target)}/reopen`, { method: 'POST', body: JSON.stringify({ step }) }),
    deleteAction: (id: number) => request(`/action/${id}`, { method: 'DELETE' }),
    agents: () => request<{ agents: ManagedAgent[]; palette: string[] }>('/agents'),
    createAgent: (name: string, color?: string) => request<NewKey>('/agents', { method: 'POST', body: JSON.stringify({ name, color }) }),
    rotateAgent: (name: string) => request<NewKey>(`/agents/${enc(name)}/rotate`, { method: 'POST' }),
    revokeAgent: (name: string) => request(`/agents/${enc(name)}/revoke`, { method: 'POST' }),
    deleteAgent: (name: string) => request(`/agents/${enc(name)}`, { method: 'DELETE' }),
    colorAgent: (name: string, color: string) => request(`/agents/${enc(name)}/color`, { method: 'PUT', body: JSON.stringify({ color }) }),
    email: () => request<EmailState>('/email'),
    emailConnect: (provider: string) => request<{ url: string }>(`/email/${enc(provider)}/connect`, { method: 'POST' }),
    emailSync: (id: string) => request<{ summary: EmailSync }>(`/email/${enc(id)}/sync`, { method: 'POST' }),
    emailAuto: (id: string, auto: boolean) => request(`/email/${enc(id)}/auto`, { method: 'PUT', body: JSON.stringify({ auto }) }),
    emailDisconnect: (id: string) => request<{ revoked_at_provider: boolean; note: string | null }>(`/email/${enc(id)}`, { method: 'DELETE' }),
  };
}

const KEY_STORAGE = 'hub.dashboardKey';
export const savedKey = {
  get: (): string | null => {
    try {
      return localStorage.getItem(KEY_STORAGE);
    } catch {
      return null;
    }
  },
  set: (k: string) => localStorage.setItem(KEY_STORAGE, k),
  clear: () => localStorage.removeItem(KEY_STORAGE),
};
