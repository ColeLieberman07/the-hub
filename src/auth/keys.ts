import type { Caller, Env } from '../env';

/**
 * API keys are Worker secrets named HUB_KEY_<AGENT>. Adding a platform is
 * `wrangler secret put HUB_KEY_ZAPIER`: no code change.
 *
 * Keys are compared as SHA-256 digests with a constant-time comparison, and
 * only an 8-hex fingerprint is ever stored or displayed.
 */

interface KeyEntry {
  agent: string;
  digest: Uint8Array;
  fp: string;
}

const PREFIX = 'HUB_KEY_';
const MIN_KEY_LENGTH = 24;

let cache: { signature: string; entries: Promise<KeyEntry[]> } | null = null;

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

function hex(bytes: Uint8Array, n = bytes.length): string {
  return [...bytes.slice(0, n)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function keyVars(env: Env): Array<[string, string]> {
  return Object.entries(env as unknown as Record<string, unknown>)
    .filter((e): e is [string, string] => e[0].startsWith(PREFIX) && typeof e[1] === 'string' && e[1].length >= MIN_KEY_LENGTH)
    .sort(([a], [b]) => a.localeCompare(b));
}

function entries(env: Env): Promise<KeyEntry[]> {
  const vars = keyVars(env);
  const signature = vars.map(([name, v]) => `${name}:${v.length}`).join('|');
  if (cache?.signature !== signature) {
    cache = {
      signature,
      entries: Promise.all(
        vars.map(async ([name, value]) => {
          const digest = await sha256(value);
          return { agent: name.slice(PREFIX.length).toLowerCase(), digest, fp: hex(digest, 4) };
        }),
      ),
    };
  }
  return cache.entries;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean };
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Resolve a presented key to an agent identity, or null. Checks every entry (no early exit). */
export async function resolveAgentKey(env: Env, presented: string | null | undefined): Promise<Caller | null> {
  if (!presented || presented.length < MIN_KEY_LENGTH || presented.length > 256) return null;
  const digest = await sha256(presented);
  let match: KeyEntry | null = null;
  for (const entry of await entries(env)) {
    if (constantTimeEqual(digest, entry.digest)) match = entry;
  }
  return match ? { agent: match.agent, keyId: `${match.agent}:${match.fp}` } : null;
}

export async function isDashboardKey(env: Env, presented: string | null | undefined): Promise<boolean> {
  if (!env.DASHBOARD_KEY || !presented || presented.length > 256) return false;
  const [a, b] = await Promise.all([sha256(presented), sha256(env.DASHBOARD_KEY)]);
  return constantTimeEqual(a, b);
}

/** Names of all configured agents (for dashboard chips, even before first contact). */
export function configuredAgents(env: Env): string[] {
  return keyVars(env).map(([name]) => name.slice(PREFIX.length).toLowerCase());
}

export const DASHBOARD_CALLER: Caller = { agent: 'dashboard', keyId: 'dashboard:admin' };
