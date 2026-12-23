import type { CrmMatch, CrmOverview, EmailState, EmailSync, HubEvent, HubSettings, ManagedAgent, MemoryDetail, NewKey, Pulse, Snapshot, TargetDetail, TeamState, WeeklySummary } from './types';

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

async function send<T>(url: string, init: RequestInit, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...headers } });
  } catch {
    throw new ApiError(0, 'network', 'Can’t reach the hub. Check your connection.');
  }
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: { code: string; message: string; hint?: string } } | null;
  if (!res.ok || !body?.ok) {
    throw new ApiError(res.status, body?.error?.code ?? 'http_error', body?.error?.message ?? `Request failed (${res.status})`, body?.error?.hint);
  }
  return body as T;
}

/** Invites are accepted before there is a key: the one-time token is the credential. */
export const joinApi = {
  check: (token: string) => send<{ for_user: string | null; expires_at: string }>('/api/join/check', { method: 'POST', body: JSON.stringify({ token }) }),
  accept: (token: string, handle?: string, name?: string) => send<{ user: string; key: string }>('/api/join', { method: 'POST', body: JSON.stringify({ token, handle, name }) }),
};

export function createApi(key: string) {
  const request = <T>(path: string, init: RequestInit = {}) => send<T>(`/api/admin${path}`, init, { authorization: `Bearer ${key}` });

  const enc = encodeURIComponent;
  return {
    pulse: () => request<Pulse>('/pulse'),
    audit: (filter: Record<string, string>) => request<{ entries: HubEvent[]; next_before: number | null; formats: string[] }>(`/audit?${new URLSearchParams(filter)}`),
    /** A file, so it can't go through `request`; the key stays in the header, never the URL. */
    auditExport: async (format: string, filter: Record<string, string>) => {
      const res = await fetch(`/api/admin/audit/export?${new URLSearchParams({ ...filter, format })}`, { headers: { authorization: `Bearer ${key}` } });
      if (!res.ok) throw new ApiError(res.status, 'http_error', `Export failed (${res.status})`);
      return { file: await res.blob(), truncated: res.headers.has('x-hub-truncated-before') };
    },
    summary: (week?: string) => request<WeeklySummary>(`/summary?offset=${-new Date().getTimezoneOffset()}${week ? `&week=${enc(week)}` : ''}`),
    settings: () => request<HubSettings>('/settings'),
    saveSettings: (body: { summary?: Partial<HubSettings['summary']>; connectors?: Record<string, boolean> }) => request<HubSettings>('/settings', { method: 'PUT', body: JSON.stringify(body) }),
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
    team: () => request<TeamState>('/team'),
    setName: (name: string) => request('/team/me', { method: 'PUT', body: JSON.stringify({ name }) }),
    shareTopic: (topic: string, shared: boolean) => request(`/team/topics/${enc(topic)}`, { method: 'PUT', body: JSON.stringify({ shared }) }),
    createInvite: (expiresHours: number, forUser?: string) => request<{ id: string; link: string; expires_at: string }>('/team/invites', { method: 'POST', body: JSON.stringify({ expires_hours: expiresHours, for_user: forUser }) }),
    revokeInvite: (id: string) => request(`/team/invites/${enc(id)}`, { method: 'DELETE' }),
    removePerson: (id: string) => request(`/team/people/${enc(id)}/remove`, { method: 'POST' }),
    crmList: () => request<{ connectors: Array<{ name: string; label: string }> }>('/connectors'),
    crm: (name: string) => request<CrmOverview>(`/connectors/${enc(name)}/overview`),
    crmSave: (name: string, body: { enabled?: boolean; write?: boolean; recent_days?: number }) => request<CrmOverview>(`/connectors/${enc(name)}/settings`, { method: 'PUT', body: JSON.stringify(body) }),
    crmTest: (name: string) => request<{ connected: boolean; org_type?: string | null; code?: string }>(`/connectors/${enc(name)}/test`, { method: 'POST' }),
    crmWrite: (name: string, id: number, action: 'approve' | 'reject' | 'retry') => request<CrmOverview>(`/connectors/${enc(name)}/writes/${id}/${action}`, { method: 'POST' }),
    crmMatches: (name: string, id: number) => request<{ records: CrmMatch[] }>(`/connectors/${enc(name)}/writes/${id}/matches`),
    crmPick: (name: string, id: number, recordId: string) => request<CrmOverview>(`/connectors/${enc(name)}/writes/${id}/pick`, { method: 'POST', body: JSON.stringify({ record_id: recordId }) }),
    crmRevoke: (name: string, contact: string) => request<CrmOverview>(`/connectors/${enc(name)}/revoke`, { method: 'POST', body: JSON.stringify({ contact }) }),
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
