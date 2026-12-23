export type Status = 'claimed' | 'found' | 'shortlisted' | 'in_progress' | 'done' | 'failed' | 'dismissed' | 'released' | 'refused' | 'reopened';
export type TargetState = 'free' | 'expired' | Exclude<Status, 'refused'>;
export type Kind = 'preference' | 'decision' | 'deadline' | 'fact' | 'contact';

export interface AgentInfo {
  agent: string;
  configured: boolean;
  color?: string | null;
  status?: 'active' | 'revoked' | null;
  last_seen_at: string | null;
  last_tool: string | null;
}

export interface Action {
  id: number;
  target: string;
  agent: string;
  source_key: string;
  status: Status;
  note: string | null;
  created_at: string;
  claim_expires_at: string | null;
  url?: string | null;
  topic?: string | null;
  step?: string;
  receipt?: string;
  block_reason?: string;
  blocked_by?: string;
}

/** A blocked duplicate action, as the counter counts it (same rule as DUPLICATE in src/core/ledger.ts). */
export const isDuplicate = (a: Action): boolean => a.status === 'refused' && ['held', 'done'].includes(a.block_reason ?? 'held');

export interface Memory {
  id: string;
  fact: string;
  topic: string;
  kind: Kind;
  source_agent: string;
  source_key: string;
  created_at: string;
  active: boolean;
  replaces_id: string | null;
  replaced_by: string | null;
  forgotten_at: string | null;
  forgotten_by: string | null;
  /** Whose fact this is; only in team mode. */
  user?: string;
}

export interface OpenClaim {
  target: string;
  agent: string | null;
  state?: string;
  step?: string;
  topic?: string | null;
  source_key: string | null;
  claimed_at: string | null;
  expires_at: string;
}

export interface Snapshot {
  rev: number;
  now: string;
  agents: AgentInfo[];
  stats: { memories: number; actions_today: number; open_claims: number; duplicates_blocked: number; duplicates_blocked_today: number };
  actions: Action[];
  memories: Memory[];
  claims: OpenClaim[];
  /** The activity feed: every kind of event the viewer may read. */
  events: HubEvent[];
}

/** The hub's one event shape (src/core/audit.ts). */
export interface HubEvent {
  id: number;
  at: string;
  kind: string;
  label: string;
  category: string;
  person: string;
  agent: string;
  subject: string | null;
  topic: string | null;
  outcome: string;
  detail: string | null;
  receipt: string | null;
  payload: Record<string, unknown>;
  redacted: boolean;
  source_id: string | null;
}

export interface WeeklySummary {
  from: string;
  to: string;
  events: number;
  truncated: boolean;
  sections: Array<{ id: string; title: string; rows: Array<{ label: string; value?: number; note?: string }> }>;
}

export interface HubSettings {
  summary: { week_start: number; utc_offset_minutes: number; sections: string[] | null };
  sections: Array<{ id: string; title: string }>;
  connectors: Array<{ name: string; label: string; enabled: boolean; own_panel?: boolean }>;
}

/** Who is signed in. `team`: the database has team mode. */
export interface Viewer {
  me: string;
  owner: boolean;
  team: boolean;
  /** The database has the event log (audit and weekly summary). */
  events: boolean;
}

export interface Pulse extends Viewer {
  rev: number;
  now: string;
  agents: AgentInfo[];
  people: Array<{ id: string; name: string }>;
}

export interface Person {
  id: string;
  name: string;
  role: 'owner' | 'member';
  status: 'active' | 'removed';
  created_at: string;
}

export interface Invite {
  id: string;
  for_user: string | null;
  state: 'open' | 'used' | 'revoked' | 'expired';
  used_by: string | null;
  created_at: string;
  expires_at: string;
}

export interface TeamState {
  me: string;
  owner: boolean;
  people: Person[];
  shares: Array<{ user: string; topic: string; shared_at: string }>;
  /** The signed-in person's own topics. */
  topics: Array<{ topic: string; items: number; facts: number; shared: boolean }>;
  /** Empty for teammates. */
  invites: Invite[];
}

export interface TargetDetail {
  target: string;
  state: TargetState;
  holder: string | null;
  topic?: string | null;
  expires_at: string | null;
  updated_at: string | null;
  advice: string;
  history: Action[];
  /** Someone else's item in a topic they haven't shared: only state, who and when. */
  private?: boolean;
  receipt?: string;
  outcome_unknown?: boolean;
  steps?: Array<{ step: string; state: TargetState; holder: string | null; expires_at: string | null; receipt: string | null }>;
}

export interface MemoryDetail {
  id: string;
  chain: Array<Omit<Memory, 'source_key' | 'forgotten_by'>>;
}

export type Selection = { type: 'target'; target: string; actionId?: number } | { type: 'memory'; id: string };

export interface ManagedAgent {
  name: string;
  color: string;
  status: 'active' | 'revoked';
  key_masked: string | null;
  key_fp: string | null;
  source: 'dashboard' | 'imported';
  created_at: string;
  key_created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  last_tool: string | null;
  items_found: number;
  duplicates_blocked: number;
  memories_saved: number;
}

/** Returned once, when a key is created or rotated. */
export interface NewKey {
  agent: string;
  key: string;
  mcp_url: string;
  rest_base: string;
  header: string;
}

export interface EmailProvider {
  id: 'gmail' | 'outlook';
  label: string;
  configured: boolean;
  scopes: string[];
  redirect_uri: string;
}

export interface EmailSync {
  read: number;
  kept: number;
  skipped: number;
  more: boolean;
  at: string;
  error?: string;
}

export interface EmailConnection {
  id: string;
  provider: 'gmail' | 'outlook';
  account: string;
  auto_sync: boolean;
  connected_at: string;
  last_sync_at: string | null;
  last_sync: EmailSync | null;
}

export interface EmailFact {
  id: number;
  connection_id: string;
  category: string;
  fact: string;
  sender_domain: string | null;
  email_date: string | null;
  link: string | null;
  target: string | null;
  memory_id: string | null;
  created_at: string;
}

export interface EmailState {
  token_key: boolean;
  providers: EmailProvider[];
  connections: EmailConnection[];
  facts: EmailFact[];
}

export interface CrmWrite {
  id: number;
  status: 'approval' | 'queued' | 'sending' | 'choose' | 'no_match' | 'written' | 'failed';
  target: string;
  contact: string;
  person: string;
  agent: string;
  done_at: string;
  receipt: string;
  attempts: number;
  error_code: string | null;
  record_id: string | null;
}

export interface CrmOverview {
  name: string;
  label: string;
  configured: boolean;
  enabled: boolean;
  write: boolean;
  recent_days: number;
  usage: { used: number; max: number | null; at: string | null } | null;
  paused_until: string | null;
  writes: CrmWrite[];
  approved: Array<{ contact: string; approved_at: string }>;
}

export interface CrmMatch {
  id: string;
  type: 'contact' | 'lead';
  name: string | null;
  owner: string | null;
  status: string | null;
}
