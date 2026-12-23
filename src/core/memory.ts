import type { HubContext } from '../env';
import { HybridSearch } from '../search/hybrid';
import { HubError } from './errors';
import { findSensitive } from './sensitive';
import { agentName } from './team';
import { seenByTopic } from './visibility';
import { bumpRev, iso, jaccard, normalizeFact, normalizeTopic, shortId, wordSet } from './util';

export const KINDS = ['preference', 'decision', 'deadline', 'fact', 'contact'] as const;
export type Kind = (typeof KINDS)[number];

export interface MemoryRow {
  id: string;
  fact: string;
  topic: string;
  kind: Kind;
  source_agent: string;
  source_key: string;
  created_at: number;
  replaces_id: string | null;
  replaced_by: string | null;
  active: number;
  forgotten_at: number | null;
  forgotten_by: string | null;
  user_id?: string;
}

export interface MemoryView {
  id: string;
  fact: string;
  topic: string;
  kind: Kind;
  source_agent: string;
  /** The person whose fact it is. */
  user?: string;
  created_at: string;
  active: boolean;
  replaces_id: string | null;
  replaced_by: string | null;
  forgotten_at: string | null;
  match?: 'keyword' | 'meaning' | 'both';
}

export interface NearDuplicate {
  id: string;
  fact: string;
  topic: string;
  similarity: number;
}

const NEAR_DUP_COSINE = 0.9;
const NEAR_DUP_JACCARD = 0.7;
const COLUMNS = 'id, fact, topic, kind, source_agent, source_key, created_at, replaces_id, replaced_by, active, forgotten_at, forgotten_by';
export const memoryColumns = (ctx: HubContext) => (ctx.team ? `${COLUMNS}, user_id` : COLUMNS);
/** SQL: `AND` the caller may see memories row `m`; `?n` holds the caller's person. Empty without teams. */
export const andVisible = (ctx: HubContext, n: number) => (ctx.team ? `AND ${seenByTopic('m', `?${n}`)}` : '');
export const meParam = (ctx: HubContext): string[] => (ctx.team ? [ctx.caller.user] : []);

export function toView(ctx: HubContext, row: MemoryRow, match?: MemoryView['match']): MemoryView {
  const view: MemoryView = {
    id: row.id,
    fact: row.fact,
    topic: row.topic,
    kind: row.kind,
    source_agent: agentName(ctx, row.source_agent),
    created_at: iso(row.created_at)!,
    active: row.active === 1,
    replaces_id: row.replaces_id,
    replaced_by: row.replaced_by,
    forgotten_at: iso(row.forgotten_at),
  };
  if (row.user_id) view.user = row.user_id;
  if (match) view.match = match;
  return view;
}

/** A fact the caller may see, or null: a private one looks exactly like one that doesn't exist. */
export async function getMemory(ctx: HubContext, id: string): Promise<MemoryRow | null> {
  return ctx.env.DB.prepare(`SELECT ${memoryColumns(ctx)} FROM memories m WHERE m.id = ?1 ${andVisible(ctx, 2)}`).bind(id, ...meParam(ctx)).first<MemoryRow>();
}

/** Only the author changes a fact: a teammate's replacement would vanish from the author's own topic. */
function assertMine(ctx: HubContext, row: MemoryRow, field: string): void {
  if (row.user_id && row.user_id !== ctx.caller.user) {
    throw new HubError('forbidden', `Memory ${row.id} belongs to ${row.user_id}; only their agents can change it.`, { field, hint: 'Store your own fact instead, without replaces_id.' });
  }
}

async function getMany(ctx: HubContext, ids: string[]): Promise<Map<string, MemoryRow>> {
  if (ids.length === 0) return new Map();
  const placeholders = ids.map((_, i) => `?${i + 1}`).join(',');
  const { results } = await ctx.env.DB.prepare(`SELECT ${memoryColumns(ctx)} FROM memories WHERE id IN (${placeholders})`).bind(...ids).all<MemoryRow>();
  return new Map(results.map((r) => [r.id, r]));
}

/** Follow replaced_by links to the fact that is current today. */
async function currentVersionOf(ctx: HubContext, row: MemoryRow): Promise<MemoryRow> {
  let cur = row;
  for (let hops = 0; cur.replaced_by && hops < 20; hops++) {
    const next = await getMemory(ctx, cur.replaced_by);
    if (!next) break;
    cur = next;
  }
  return cur;
}

export async function topicCounts(ctx: HubContext): Promise<Array<{ topic: string; count: number }>> {
  const { results } = await ctx.env.DB
    .prepare(`SELECT topic, COUNT(*) AS count FROM memories m WHERE active = 1 ${andVisible(ctx, 1)} GROUP BY topic ORDER BY count DESC LIMIT 50`)
    .bind(...meParam(ctx))
    .all<{ topic: string; count: number }>();
  return results;
}

// ── remember ────────────────────────────────────────────────────────────────

export interface RememberInput {
  fact: string;
  topic: string;
  kind: Kind;
  replaces_id?: string;
}

export interface RememberResult {
  stored: boolean;
  memory: MemoryView;
  replaced?: { id: string; fact: string };
  duplicate_of?: string;
  warnings: Array<{ code: string; message: string; similar?: NearDuplicate[] }>;
}

/** Compares with the caller's own facts only: those are the ones they could replace. */
export async function findNearDuplicates(
  ctx: HubContext,
  search: HybridSearch,
  fact: string,
  exclude: Set<string>,
): Promise<NearDuplicate[]> {
  const { caller } = ctx;
  const found = new Map<string, NearDuplicate>();

  // Meaning: cosine similarity on embeddings.
  if (search.vector) {
    try {
      const hits = await search.vector.search({ q: fact, limit: 5, viewer: meParam(ctx)[0] });
      for (const h of hits) if (h.score >= NEAR_DUP_COSINE && !exclude.has(h.id)) found.set(h.id, { id: h.id, fact: '', topic: '', similarity: h.score });
    } catch (e) {
      console.warn(JSON.stringify({ level: 'warn', msg: 'near-dup vector check skipped', error: String(e) }));
    }
  }

  // Lexical: catches facts written seconds ago that Vectorize hasn't made queryable yet.
  const words = wordSet(fact);
  const kw = await search.keyword.search({ q: fact, limit: 8, viewer: meParam(ctx)[0] });
  const rows = await getMany(ctx, [...new Set([...kw.map((h) => h.id), ...found.keys()])]);
  for (const h of kw) {
    const row = rows.get(h.id);
    if (!row || exclude.has(h.id)) continue;
    const sim = jaccard(words, wordSet(row.fact));
    if (sim >= NEAR_DUP_JACCARD && (found.get(h.id)?.similarity ?? 0) < sim) found.set(h.id, { id: h.id, fact: '', topic: '', similarity: sim });
  }

  const out: NearDuplicate[] = [];
  for (const dup of found.values()) {
    const row = rows.get(dup.id);
    if (!row || row.active !== 1 || (row.user_id ?? caller.user) !== caller.user) continue; // stale vector for an inactive fact
    out.push({ id: row.id, fact: row.fact, topic: row.topic, similarity: Math.round(dup.similarity * 100) / 100 });
  }
  return out.sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}

export async function remember(ctx: HubContext, input: RememberInput): Promise<RememberResult> {
  const { env, caller, now } = ctx;
  const db = env.DB;
  const fact = normalizeFact(input.fact);
  const topic = normalizeTopic(input.topic);
  if (!topic) {
    throw new HubError('validation_error', 'topic must contain at least one letter or digit.', {
      field: 'topic',
      hint: 'Use a short grouping word like "job-search", "travel", "sales" or "profile".',
      example: 'travel',
    });
  }

  for (const [field, text] of [['fact', fact], ['topic', input.topic]] as const) {
    const finding = findSensitive(text);
    if (finding) {
      throw new HubError('sensitive_content', `Refused to store this ${field}: it ${finding.reason}.`, {
        field,
        hint:
          'Shared memory is readable by every connected agent. Never store passwords, keys, card numbers or ID numbers. ' +
          'Store a pointer instead, e.g. "The Workday password is in the user\'s password manager."',
        details: { detected: finding.kind },
      });
    }
  }

  const warnings: RememberResult['warnings'] = [];
  if ((fact.match(/[.!?](\s|$)/g) ?? []).length > 1) {
    warnings.push({ code: 'multiple_sentences', message: 'Stored, but memories work best as one fact per call. Split unrelated facts.' });
  }

  // Validate the fact being replaced.
  let old: MemoryRow | null = null;
  if (input.replaces_id) {
    old = await getMemory(ctx, input.replaces_id);
    if (!old) {
      throw new HubError('not_found', `No memory with id ${input.replaces_id}.`, {
        field: 'replaces_id',
        hint: 'Call recall to find the current id of the fact you want to replace, or omit replaces_id to add a new fact.',
      });
    }
    assertMine(ctx, old, 'replaces_id');
    if (old.active !== 1) {
      const current = await currentVersionOf(ctx, old);
      throw new HubError('conflict', `Memory ${old.id} is no longer active${old.replaced_by ? `; it was replaced by ${old.replaced_by}` : ' (it was forgotten)'}.`, {
        field: 'replaces_id',
        hint: current.active === 1 ? `Replace the current version instead: replaces_id="${current.id}".` : 'Omit replaces_id to store this as a new fact.',
        details: { current_id: current.active === 1 ? current.id : null },
      });
    }
  }

  // Exact duplicate: idempotent no-op (safe for retries).
  const exact = await db
    .prepare(`SELECT ${memoryColumns(ctx)} FROM memories WHERE active = 1 AND lower(fact) = lower(?1) ${ctx.team ? 'AND user_id = ?2' : ''} LIMIT 1`)
    .bind(fact, ...meParam(ctx))
    .first<MemoryRow>();
  if (exact && exact.id !== old?.id) {
    return {
      stored: false,
      memory: toView(ctx, exact),
      duplicate_of: exact.id,
      warnings: [{ code: 'exact_duplicate', message: `This exact fact is already stored as ${exact.id}; nothing was added.` }],
    };
  }

  const search = new HybridSearch(env);
  const exclude = new Set<string>(old ? [old.id] : []);
  const similar = await findNearDuplicates(ctx, search, fact, exclude);
  if (similar.length) {
    warnings.push({
      code: 'near_duplicate',
      message:
        'Stored, but a very similar active fact already exists. If the new fact updates it, call forget on the new id and ' +
        `remember again with replaces_id="${similar[0]!.id}" so agents don't see conflicting versions.`,
      similar,
    });
  }

  const id = shortId('m');
  const userCol = ctx.team ? ', user_id' : '';
  const insert = old
    ? db
        .prepare(
          `INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, replaces_id, active${userCol})
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1${ctx.team ? ', ?9' : ''}
            WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?8 AND active = 1)`,
        )
        .bind(id, fact, topic, input.kind, caller.agent, caller.keyId, now, old.id, ...meParam(ctx))
    : db
        .prepare(
          `INSERT INTO memories (id, fact, topic, kind, source_agent, source_key, created_at, active${userCol})
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1${ctx.team ? ', ?8' : ''})`,
        )
        .bind(id, fact, topic, input.kind, caller.agent, caller.keyId, now, ...meParam(ctx));

  const statements = [insert];
  if (old) {
    statements.push(
      db.prepare(`UPDATE memories SET active = 0, replaced_by = ?1 WHERE id = ?2 AND active = 1 AND EXISTS (SELECT 1 FROM memories WHERE id = ?1)`).bind(id, old.id),
    );
  }
  statements.push(bumpRev(db));
  const results = await db.batch(statements);

  if (old && results[0]!.meta.changes === 0) {
    // Another agent replaced the same fact between our read and write.
    throw new HubError('conflict', `Memory ${old.id} was replaced by another agent a moment ago.`, {
      field: 'replaces_id',
      hint: 'Call recall to see the new version, then decide whether to replace it.',
    });
  }

  ctx.waitUntil(
    Promise.all([search.indexActive({ id, fact, topic, kind: input.kind }), old ? search.removeInactive([old.id]) : Promise.resolve()]),
  );

  const memory: MemoryView = {
    id,
    fact,
    topic,
    kind: input.kind,
    source_agent: agentName(ctx, caller.agent),
    ...(ctx.team ? { user: caller.user } : {}),
    created_at: iso(now)!,
    active: true,
    replaces_id: old?.id ?? null,
    replaced_by: null,
    forgotten_at: null,
  };
  return { stored: true, memory, replaced: old ? { id: old.id, fact: old.fact } : undefined, warnings };
}

// ── recall ──────────────────────────────────────────────────────────────────

export interface RecallInput {
  topic?: string;
  q?: string;
  include_history?: boolean;
  limit?: number;
}

export interface RecallResult {
  memories: MemoryView[];
  search_mode: 'hybrid' | 'keyword' | 'list';
  topics?: Array<{ topic: string; count: number }>;
}

export async function recall(ctx: HubContext, input: RecallInput): Promise<RecallResult> {
  const db = ctx.env.DB;
  const viewer = meParam(ctx)[0];
  const limit = input.limit ?? 20;
  const topic = input.topic ? normalizeTopic(input.topic) : undefined;
  const history = input.include_history ?? false;

  let memories: MemoryView[];
  let mode: RecallResult['search_mode'];

  if (input.q?.trim()) {
    const search = new HybridSearch(ctx.env);
    const outcome = await search.search({ q: input.q, topic, limit, includeInactive: history, viewer });
    const rows = await getMany(ctx, outcome.hits.map((h) => h.id));
    memories = outcome.hits
      .map((h) => ({ h, row: rows.get(h.id) }))
      .filter(({ row }) => row && (history || row.active === 1) && (!topic || row.topic === topic))
      .slice(0, limit)
      .map(({ h, row }) => toView(ctx, row!, h.match));
    mode = outcome.mode;
  } else {
    const where: string[] = [];
    const params: unknown[] = [];
    if (!history) where.push('active = 1');
    if (topic) {
      params.push(topic);
      where.push(`topic = ?${params.length}`);
    }
    if (viewer) {
      params.push(viewer);
      where.push(seenByTopic('m', `?${params.length}`));
    }
    params.push(limit);
    const { results } = await db
      .prepare(
        `SELECT ${memoryColumns(ctx)} FROM memories m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY active DESC, created_at DESC LIMIT ?${params.length}`,
      )
      .bind(...params)
      .all<MemoryRow>();
    memories = results.map((r) => toView(ctx, r));
    mode = 'list';
  }

  const result: RecallResult = { memories, search_mode: mode };
  if (memories.length === 0) result.topics = await topicCounts(ctx);
  return result;
}

// ── forget ──────────────────────────────────────────────────────────────────

export interface ForgetResult {
  forgotten: boolean;
  id: string;
  fact: string;
  note?: string;
}

export async function forget(ctx: HubContext, id: string): Promise<ForgetResult> {
  const db = ctx.env.DB;
  const [update] = await db.batch([
    db.prepare(`UPDATE memories SET active = 0, forgotten_at = ?1, forgotten_by = ?2 WHERE id = ?3 AND active = 1 ${ctx.team ? 'AND user_id = ?4' : ''}`).bind(ctx.now, ctx.caller.keyId, id, ...meParam(ctx)),
    bumpRev(db),
  ]);
  const row = await getMemory(ctx, id);
  if (!row) {
    throw new HubError('not_found', `No memory with id ${id}.`, {
      field: 'id',
      hint: 'Ids look like m_k3x9p2ab. Call recall to find the right one.',
    });
  }
  assertMine(ctx, row, 'id');
  if (update!.meta.changes === 0) {
    return {
      forgotten: false,
      id,
      fact: row.fact,
      note: row.replaced_by ? `Already inactive: replaced by ${row.replaced_by}.` : 'Already forgotten; nothing changed.',
    };
  }
  ctx.waitUntil(new HybridSearch(ctx.env).removeInactive([id]));
  return { forgotten: true, id, fact: row.fact };
}

/** The full replace chain a memory belongs to, oldest first (dashboard drawer). */
export async function memoryChain(ctx: HubContext, id: string): Promise<MemoryView[]> {
  const start = await getMemory(ctx, id);
  if (!start) throw new HubError('not_found', `No memory with id ${id}.`, { field: 'id' });
  const back: MemoryRow[] = [];
  let cur: MemoryRow | null = start;
  for (let i = 0; cur?.replaces_id && i < 20; i++) {
    cur = await getMemory(ctx, cur.replaces_id);
    if (cur) back.unshift(cur);
  }
  const forward: MemoryRow[] = [];
  cur = start;
  for (let i = 0; cur?.replaced_by && i < 20; i++) {
    cur = await getMemory(ctx, cur.replaced_by);
    if (cur) forward.push(cur);
  }
  return [...back, start, ...forward].map((r) => toView(ctx, r));
}

/** Re-embed every active memory (repairs the meaning index after failures or a model change). */
export async function reindexAll(ctx: HubContext): Promise<{ indexed: number; skipped: boolean }> {
  const search = new HybridSearch(ctx.env);
  if (!search.vector) return { indexed: 0, skipped: true };
  const { results } = await ctx.env.DB.prepare(`SELECT id, fact, topic, kind FROM memories WHERE active = 1`).all<{
    id: string;
    fact: string;
    topic: string;
    kind: string;
  }>();
  await search.vector.indexMany(results);
  return { indexed: results.length, skipped: false };
}
