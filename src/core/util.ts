const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // no 0/1/i/l/o: easy for a model or person to quote

export function shortId(prefix: string, length = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}

export function token(): string {
  return crypto.randomUUID();
}

/** "just now", "4m ago", "3h ago", "2d ago"; future values: "in 23m". */
export function relative(ts: number, now: number): string {
  const diff = now - ts;
  const abs = Math.abs(diff);
  const s = Math.round(abs / 1000);
  let unit: string;
  if (s < 45) return diff >= 0 ? 'just now' : 'in <1m';
  if (s < 3600) unit = `${Math.max(1, Math.round(s / 60))}m`;
  else if (s < 86400) unit = `${Math.round(s / 3600)}h`;
  else unit = `${Math.round(s / 86400)}d`;
  return diff >= 0 ? `${unit} ago` : `in ${unit}`;
}

export function iso(ts: number | null | undefined): string | null {
  return ts == null ? null : new Date(ts).toISOString();
}

/** Topics are free-form for the caller but stored as slugs so grouping works. */
export function normalizeTopic(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** Lowercase word set, for cheap lexical similarity. */
export function wordSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

export function normalizeFact(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function clip(text: string | null | undefined, max: number): string {
  if (!text) return '';
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Statement that bumps the dashboard's change counter. Include it in every write batch. */
export function bumpRev(db: D1Database): D1PreparedStatement {
  return db.prepare(`UPDATE meta SET v = v + 1 WHERE k = 'rev'`);
}
