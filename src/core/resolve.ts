/**
 * Recognizing "the same item" across agents, in any domain:
 *  - entity aliases: the middle part of verb:entity:item is canonicalized via
 *    the entity_aliases table (organizations, people, products, places), after
 *    stripping legal suffixes: coke-canada → coca-cola, bank-of-montreal → bmo;
 *  - links: a normalized url_key lets an item logged as
 *    book:air-canada:yyz-sfo-mar14 be recognized when another agent calls it
 *    book:aircanada:toronto-sf-march-14 with the same booking page, listing,
 *    product page, profile or article;
 *  - contacts: an email:* item for a person already contacted keeps the name it
 *    was first recorded under. This is only the friendly path: two agents
 *    racing under different names are stopped by the ledger (core/ledger.ts).
 */

import type { HubContext } from '../env';
import { normalizeContact } from './ledger';
import { seen, seenEvent } from './visibility';

export const ENTITY_KINDS = ['organization', 'person', 'product', 'place', 'other'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

const LEGAL_SUFFIX = /-(inc|ltd|llc|corp|corporation|limited|plc|ulc|gmbh|co-ltd)$/;

export interface AliasRow {
  alias: string;
  canonical: string;
  kind: EntityKind;
}

/** All aliases (admin listing). */
export async function listAliases(db: D1Database): Promise<AliasRow[]> {
  const { results } = await db.prepare(`SELECT alias, canonical, kind FROM entity_aliases ORDER BY canonical, alias`).all<AliasRow>();
  return results;
}

/**
 * Canonical entity slug. Looks up only the name given (and its
 * legal-suffix-stripped form) on every call: always fresh across isolates,
 * at most 2 indexed row reads.
 */
export async function canonicalEntity(db: D1Database, entity: string): Promise<string> {
  const stripped = entity.replace(LEGAL_SUFFIX, '');
  const { results } = await db
    .prepare(`SELECT alias, canonical FROM entity_aliases WHERE alias IN (?1, ?2)`)
    .bind(entity, stripped)
    .all<{ alias: string; canonical: string }>();
  return results.find((r) => r.alias === entity)?.canonical ?? results.find((r) => r.alias === stripped)?.canonical ?? stripped;
}

// ── links ───────────────────────────────────────────────────────────────────

/** Query parameters that identify the visit, not the page. */
const TRACKING_PARAM =
  /^(utm_.*|ref|ref_|refid|ref_src|referer|referrer|source|src|gh_src|lever-.*|trk|trkinfo|trackingid|tracking_id|fbclid|gclid|dclid|msclkid|yclid|igshid|si|mc_.*|_hs.*|hsa_.*|origin|from|position|pagenum|spm|share|smid|cmpid|.*session.*)$/i;

/** First http(s) URL in free text (agents often put the link in the note). */
export function extractUrl(text: string | null | undefined): string | null {
  const m = text?.match(/https?:\/\/[^\s<>"'`)\]]+/i);
  return m ? m[0].replace(/[.,;:!?]+$/, '') : null;
}

/**
 * Normalize any link to a stable key: lowercase host without www./m., no
 * fragment, no trailing slash, tracking parameters removed, remaining
 * parameters sorted. Paths keep their case (IDs are often case-sensitive).
 * A few hosts with many URL shapes per page collapse to their canonical id.
 */
export function urlKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  let host = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, '');
  if (/^[a-z]{2}\.linkedin\.com$/.test(host)) host = 'linkedin.com';

  const special = canonicalId(host, u);
  if (special) return special;

  let path = u.pathname;
  try {
    path = decodeURI(path);
  } catch {
    /* keep the encoded form */
  }
  path = path.replace(/\/+$/, '') || '/';
  const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  return `${host}${path}${query}`.slice(0, 400);
}

function canonicalId(host: string, u: URL): string | null {
  const p = u.pathname;
  if (host === 'linkedin.com') {
    const id = p.match(/\/jobs\/view\/(?:[^/]*-)?(\d{6,})/)?.[1] ?? u.searchParams.get('currentJobId');
    if (id) return `linkedin.com/jobs/view/${id}`;
  }
  if (host === 'youtu.be' && p.length > 1) return `youtube.com/watch?v=${p.slice(1).split('/')[0]}`;
  if (host === 'youtube.com' && u.searchParams.get('v')) return `youtube.com/watch?v=${u.searchParams.get('v')}`;
  if (/^amazon\.[a-z.]+$/.test(host)) {
    const asin = p.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i)?.[1];
    if (asin) return `${host}/dp/${asin.toUpperCase()}`;
  }
  if (host === 'arxiv.org') {
    const id = p.match(/\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/)?.[1];
    if (id) return `arxiv.org/abs/${id}`;
  }
  return null;
}

// ── target resolution ───────────────────────────────────────────────────────

export interface ResolvedTarget {
  /** The target the hub will use. */
  target: string;
  /** What the caller sent, if different. */
  requested: string;
  /** Set when the entity part was rewritten from an alias. */
  entity_alias?: { from: string; to: string };
  /** Set when an existing item with the same link was found. */
  matched_url?: { url_key: string; existing_target: string };
  /** Set when this person was already emailed (or is being emailed) under another item name. */
  matched_contact?: { contact: string; existing_target: string };
  url: string | null;
  url_key: string | null;
}

/**
 * Canonicalize a (format-valid) target: entity alias first, then, if a link is
 * known (explicit or found in the note), reuse the existing item already
 * recorded for that link with the same verb.
 */
export async function resolveTarget(ctx: HubContext, target: string, opts: { url?: string | null; note?: string | null; contact?: string | null } = {}): Promise<ResolvedTarget> {
  return (await resolveTargets(ctx, [{ target, ...opts }]))[0]!;
}

/**
 * Resolve many targets in ONE database round trip: per item, one alias lookup
 * and (if it has a link) one lookup of items already recorded under that link.
 * A teammate's private item is never offered as a match, since that would give
 * away its name; claiming the same thing is still blocked by the ledger.
 */
export async function resolveTargets(ctx: HubContext, items: Array<{ target: string; url?: string | null; note?: string | null; contact?: string | null }>): Promise<ResolvedTarget[]> {
  const db = ctx.env.DB;
  const me = ctx.team ? [ctx.caller.user] : [];
  const plans = items.map((it) => {
    const [verb, entity, item] = it.target.split(':') as [string, string, string];
    const url = it.url?.trim() || extractUrl(it.note);
    const key = urlKey(url);
    const contact = verb === 'email' ? normalizeContact(it.contact) : null;
    return { it, contact, verb, entity, item, stripped: entity.replace(LEGAL_SUFFIX, ''), url: url && key ? url : null, key: url && key ? key : null };
  });
  const stmts: D1PreparedStatement[] = [];
  for (const p of plans) {
    stmts.push(db.prepare(`SELECT alias, canonical FROM entity_aliases WHERE alias IN (?1, ?2)`).bind(p.entity, p.stripped));
    if (p.key) {
      stmts.push(
        db
          .prepare(`SELECT a.target FROM actions a WHERE a.url_key = ?1 AND a.target LIKE ?2 AND a.status <> 'refused' ${ctx.team ? `AND ${seenEvent('a', '?3')}` : ''} GROUP BY a.target ORDER BY MAX(a.id) DESC LIMIT 10`)
          .bind(p.key, `${p.verb}:%`, ...me),
      );
    }
    if (p.contact) {
      stmts.push(
        db.prepare(`SELECT o.target FROM ledger o WHERE o.contact = ?1 AND o.target LIKE 'email:%' ${ctx.team ? `AND ${seen('o', '?2')}` : ''} ORDER BY o.state IN ('done','in_progress') DESC, o.id DESC LIMIT 10`).bind(p.contact, ...me),
      );
    }
  }
  const results = stmts.length ? await db.batch(stmts) : [];
  let i = 0;
  /** Links seen earlier in this same list (verb-scoped), for items not yet in the database. */
  const inCall = new Map<string, string>();
  const contactsInCall = new Map<string, string>();
  return plans.map((p) => {
    const aliases = results[i++]!.results as Array<{ alias: string; canonical: string }>;
    const canonical = aliases.find((r) => r.alias === p.entity)?.canonical ?? aliases.find((r) => r.alias === p.stripped)?.canonical ?? p.stripped;
    const out: ResolvedTarget = { target: `${p.verb}:${canonical}:${p.item}`, requested: p.it.target, url: null, url_key: null };
    if (canonical !== p.entity) out.entity_alias = { from: p.entity, to: canonical };
    if (p.key) {
      out.url = p.url!.slice(0, 1000);
      out.url_key = p.key;
      const rows = results[i++]!.results as Array<{ target: string }>;
      // An item already recorded under this link keeps its name, unless it is this very target.
      if (!rows.some((r) => r.target === out.target)) {
        const existing = rows[0]?.target ?? inCall.get(`${p.verb}|${p.key}`);
        if (existing && existing !== out.target) {
          out.target = existing;
          out.matched_url = { url_key: p.key, existing_target: existing };
        }
      }
      if (!inCall.has(`${p.verb}|${p.key}`)) inCall.set(`${p.verb}|${p.key}`, out.target);
    }
    if (p.contact) {
      const existing = (results[i++]!.results as Array<{ target: string }>)[0]?.target ?? contactsInCall.get(p.contact);
      if (existing && existing !== out.target) {
        out.target = existing;
        out.matched_contact = { contact: p.contact, existing_target: existing };
      }
      if (!contactsInCall.has(p.contact)) contactsInCall.set(p.contact, out.target);
    }
    return out;
  });
}

/** One line for tool text output explaining any rewriting, or null. */
export function describeResolution(r: ResolvedTarget): string | null {
  const parts: string[] = [];
  if (r.entity_alias) parts.push(`entity "${r.entity_alias.from}" normalized to "${r.entity_alias.to}"`);
  if (r.matched_url) parts.push(`same link as existing item ${r.matched_url.existing_target}`);
  if (r.matched_contact) parts.push(`${r.matched_contact.contact} is already recorded as ${r.matched_contact.existing_target}`);
  return parts.length ? `NOTE: used ${r.target} (${parts.join('; ')}). Use this target from now on.` : null;
}
