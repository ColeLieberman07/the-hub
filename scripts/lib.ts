// Shared helpers for the verification and seed scripts (Node 24, runs .ts directly).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BASE = (process.env.HUB_URL ?? process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');

export interface Keys {
  HUB_KEY_CLAUDE: string;
  HUB_KEY_CHATGPT: string;
  HUB_KEY_N8N: string;
  DASHBOARD_KEY: string;
}
export const keys: Keys = JSON.parse(readFileSync(process.env.HUB_KEYS_FILE ?? new URL('../.keys.local.json', import.meta.url), 'utf8'));

export interface Res {
  status: number;
  body: any;
}

export async function rest(tool: string, key: string | null, body?: unknown, method = 'POST'): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers['x-hub-key'] = key;
  const res = await fetch(`${BASE}/api/v1/${tool}`, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function admin(path: string, method = 'GET', body?: unknown): Promise<Res> {
  const res = await fetch(`${BASE}/api/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${keys.DASHBOARD_KEY}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

let rpcId = 0;
export async function mcp(url: string, method: string, params: unknown = {}, headers: Record<string, string> = {}): Promise<Res> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // SSE fallback: take the last data: line
    const data = text.split('\n').filter((l) => l.startsWith('data:')).pop();
    body = data ? JSON.parse(data.slice(5)) : text;
  }
  return { status: res.status, body };
}

// ── tiny reporter ──
let passed = 0;
let failed = 0;
export function ok(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31m✗ ${name}\x1b[0m`);
    if (detail !== undefined) console.log(`    ${JSON.stringify(detail).slice(0, 600)}`);
  }
}
export function section(name: string): void {
  console.log(`\n\x1b[1m${name}\x1b[0m`);
}
export function summary(): number {
  console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}${passed} passed, ${failed} failed\x1b[0m`);
  return failed === 0 ? 0 : 1;
}
