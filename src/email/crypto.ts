/**
 * OAuth tokens are stored encrypted with AES-256-GCM. The key is the TOKEN_KEY
 * Worker secret (32 random bytes, base64); a fresh 12-byte IV per value.
 * Format: "v1.<iv b64>.<ciphertext b64>".
 */
import { HubError } from '../core/errors';
import type { Env } from '../env';

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key(env: Env): Promise<CryptoKey> {
  const raw = env.TOKEN_KEY ? unb64(env.TOKEN_KEY) : null;
  if (!raw || raw.length !== 32) {
    throw new HubError('not_configured', 'Token encryption is not set up.', { hint: 'Set the TOKEN_KEY secret (32 random bytes, base64). See EMAIL_SETUP.md.' });
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptJson(env: Env, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), data));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function decryptJson<T>(env: Env, blob: string): Promise<T> {
  const [v, iv, ct] = blob.split('.');
  if (v !== 'v1' || !iv || !ct) throw new HubError('internal', 'Stored token has an unknown format.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await key(env), unb64(ct));
  return JSON.parse(new TextDecoder().decode(pt)) as T;
}
