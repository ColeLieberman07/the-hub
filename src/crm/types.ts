/**
 * What a CRM adapter does. Everything else (recency, approval, the write queue,
 * audit, the circuit breaker) is in this folder's other files and knows no CRM.
 * An adapter never decides privacy and never stores anything.
 */
import type { Env } from '../env';

export interface CrmRecord {
  id: string;
  type: 'contact' | 'lead';
  name: string | null;
  owner: string | null;
  /** The record's own status, where the CRM has one. */
  status: string | null;
  /** Newest contact with this person that the hub did not record itself. */
  lastActivityAt: number | null;
}

/** One finished action, as it is written to the CRM. Deliberately nothing else. */
export interface CrmEntry {
  ref: string;
  target: string;
  person: string;
  agent: string;
  doneAt: number;
  receipt: string;
}

export interface CrmUsage {
  used: number;
  max: number;
}

/** One piece of work against the CRM. `signal` cancels its requests; the adapter fills in `usage`. */
export interface CrmCall {
  env: Env;
  signal: AbortSignal;
  usage?: CrmUsage;
}

/** Errors an adapter throws carry a `code` of 'auth', 'timeout', 'limit' or 'error' (see errorCode). */
export interface CrmAdapter {
  /** Lowercase slug, used in settings keys and tables. */
  name: string;
  label: string;
  /** Are its secrets set? */
  configured(env: Env): boolean;
  /** A connection test that changes nothing. */
  check(call: CrmCall): Promise<{ orgId: string; orgType: string | null }>;
  /** Contacts and open leads with exactly this email (lowercase). */
  find(call: CrmCall, email: string): Promise<CrmRecord[]>;
  /** Record the entry on the record; returns the id of what was created. */
  write(call: CrmCall, record: Pick<CrmRecord, 'id' | 'type'>, entry: CrmEntry): Promise<string>;
  /** The id of an entry already written under this ref, so a retry never writes twice. */
  findWritten(call: CrmCall, ref: string): Promise<string | null>;
}
