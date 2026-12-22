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
}

export interface Pulse {
  rev: number;
  now: string;
  agents: AgentInfo[];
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
