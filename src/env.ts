/** Worker bindings. Secrets named HUB_KEY_<AGENT> are discovered dynamically (see auth/keys.ts). */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  AI?: Ai;
  VECTORS?: VectorizeIndex;
  RL_ALL?: RateLimit;
  RL_WRITE?: RateLimit;
  DASHBOARD_KEY?: string;
  /** Email capture (all optional; Connect stays disabled until set). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MS_CLIENT_ID?: string;
  MS_CLIENT_SECRET?: string;
  /** 32 random bytes, base64: AES-GCM key for stored OAuth tokens. */
  TOKEN_KEY?: string;
  [secret: `HUB_KEY_${string}`]: string | undefined;
}

/** Who is calling. Always derived from the key, never from anything the caller says. */
export interface Caller {
  agent: string; // 'claude', 'chatgpt', 'n8n', ... or 'dashboard'
  keyId: string; // '<agent>:<first 8 hex of sha256(key)>', safe to store and display
}

/** Everything a tool implementation needs. Transports build one per request. */
export interface HubContext {
  env: Env;
  caller: Caller;
  now: number;
  /** For fire-and-forget work (vector upserts) that shouldn't delay the response. */
  waitUntil: (p: Promise<unknown>) => void;
  /** Per-call timings, filled by executeTool and reported once per request (log line + Server-Timing header). */
  timings?: ToolTiming[];
}

export interface ToolTiming {
  tool: string;
  outcome: string;
  /** Write rate-limit check. */
  rl_ms: number;
  /** The tool itself (database, search). */
  run_ms: number;
}
