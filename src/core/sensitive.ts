/**
 * Shared memory is read by every connected agent, so secrets must never land
 * in it. This is a conservative detector: it names what it found, never echoes
 * the value, and errs toward blocking.
 */

export interface SensitiveFinding {
  kind: string;
  reason: string;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

interface Rule {
  kind: string;
  reason: string;
  test: (text: string) => boolean;
}

const RULES: Rule[] = [
  {
    kind: 'password',
    reason: 'looks like a password or passcode',
    test: (t) =>
      /\b(pass(word|wd|code|phrase)?|pwd|pin)\b\s*(is|=|:|was)\s*(?=\S*[\d!@#$%^&*?])\S{4,}/i.test(t) ||
      /\b(login|credentials?)\b[^.]{0,40}\b\S+\s*\/\s*(?=\S*\d)\S{4,}/i.test(t),
  },
  {
    kind: 'api_key',
    reason: 'looks like an API key or access token',
    test: (t) =>
      /\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/.test(t) ||
      /\b(ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/.test(t) ||
      /\bAKIA[0-9A-Z]{16}\b/.test(t) ||
      /\bxox[abposr]-[A-Za-z0-9-]{10,}/.test(t) ||
      /\bAIza[0-9A-Za-z_-]{30,}/.test(t) ||
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(t) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t) ||
      /\b(api[_ -]?key|secret|token|bearer)\b\s*(is|=|:)\s*(?=\S*\d)\S{8,}/i.test(t),
  },
  {
    kind: 'card_number',
    reason: 'contains what looks like a payment card number',
    test: (t) => {
      for (const m of t.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
        const digits = m[0].replace(/\D/g, '');
        if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
      }
      return false;
    },
  },
  {
    kind: 'government_id',
    reason: 'contains what looks like a government ID (SSN, SIN, passport or similar)',
    test: (t) => {
      // US SSN: 123-45-6789 (excluding impossible area numbers).
      if (/\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/.test(t)) return true;
      // Canadian SIN: 9 digits, Luhn-valid, optionally grouped 3-3-3.
      for (const m of t.matchAll(/\b\d{3}[ -]?\d{3}[ -]?\d{3}\b/g)) {
        const digits = m[0].replace(/\D/g, '');
        if (digits.length === 9 && /\b(sin|sín|social insurance)\b/i.test(t)) return true;
        if (digits.length === 9 && /[ -]/.test(m[0]) && luhn(digits) && !/^0/.test(digits)) return true;
      }
      // Explicit labels followed by an ID-like value.
      return /\b(ssn|sin|social (security|insurance)( number)?|passport( number| no\.?)?|driver'?s? licen[cs]e( number| no\.?)?|health card( number)?|ohip)\b\s*(#|no\.?|number|is|:)?\s*[A-Z0-9][A-Z0-9 -]{5,}/i.test(t);
    },
  },
  {
    kind: 'secret_like',
    reason: 'contains a long random-looking string that may be a secret',
    test: (t) => {
      for (const m of t.matchAll(/[A-Za-z0-9+/_=-]{32,}/g)) {
        const s = m[0];
        if (/^https?/i.test(s)) continue;
        if (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && entropy(s) > 4.2) return true;
      }
      return false;
    },
  },
];

export function findSensitive(text: string): SensitiveFinding | null {
  for (const rule of RULES) {
    if (rule.test(text)) return { kind: rule.kind, reason: rule.reason };
  }
  return null;
}
