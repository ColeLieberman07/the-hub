import { seenByTopic } from '../core/visibility';
import type { Env } from '../env';
import { KeywordIndex } from './keyword';
import type { RankedHit, SearchHit, SearchQuery } from './types';
import { VectorIndex } from './vector';

const RRF_K = 60;

export interface SearchOutcome {
  hits: RankedHit[];
  /** Which strategies actually contributed. 'keyword' alone means meaning search was unavailable. */
  mode: 'hybrid' | 'keyword';
}

/**
 * Hybrid search: keyword (FTS5/bm25) and meaning (embeddings) results merged
 * with reciprocal rank fusion. If the meaning index is unavailable or fails,
 * results fall back to keyword-only and say so, never an error.
 */
export class HybridSearch {
  readonly keyword: KeywordIndex;
  readonly vector: VectorIndex | null;

  constructor(private readonly env: Env) {
    this.keyword = new KeywordIndex(env.DB);
    this.vector = env.AI && env.VECTORS ? new VectorIndex(env.AI, env.VECTORS) : null;
  }

  async search(query: SearchQuery): Promise<SearchOutcome> {
    const useVector = this.vector && !query.includeInactive;
    const [kw, vec] = await Promise.all([
      this.keyword.search(query),
      useVector ? this.vector!.search(query).then((hits) => this.visible(hits, query.viewer)).catch(logAndEmpty) : Promise.resolve(null),
    ]);
    const lists: SearchHit[][] = [kw];
    if (vec) lists.push(vec);
    return { hits: fuse(lists).slice(0, query.limit * 2), mode: vec ? 'hybrid' : 'keyword' };
  }

  /**
   * The meaning index knows nothing about people or sharing: D1 decides which
   * hits this person may see, before anything is ranked or returned.
   */
  private async visible(hits: SearchHit[], viewer?: string): Promise<SearchHit[]> {
    if (!viewer || !hits.length) return hits;
    const { results } = await this.env.DB.prepare(
      `SELECT m.id FROM memories m WHERE m.id IN (${hits.map((_, i) => `?${i + 2}`).join(',')}) AND ${seenByTopic('m', '?1')}`,
    )
      .bind(viewer, ...hits.map((h) => h.id))
      .all<{ id: string }>();
    const allowed = new Set(results.map((r) => r.id));
    return hits.filter((h) => allowed.has(h.id));
  }

  /** Keep the meaning index in sync. Failures are logged; `reindex` can repair. */
  async indexActive(memory: { id: string; fact: string; topic: string; kind: string }): Promise<void> {
    await this.vector?.index(memory).catch((e) => log('vector index failed', e));
  }

  async removeInactive(ids: string[]): Promise<void> {
    await this.vector?.remove(ids).catch((e) => log('vector remove failed', e));
  }
}

function fuse(lists: SearchHit[][]): RankedHit[] {
  const merged = new Map<string, RankedHit>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const contribution = 1 / (RRF_K + rank + 1);
      const prev = merged.get(hit.id);
      if (!prev) {
        merged.set(hit.id, {
          id: hit.id,
          score: contribution,
          match: hit.source,
          similarity: hit.source === 'meaning' ? hit.score : undefined,
        });
      } else {
        prev.score += contribution;
        if (prev.match !== hit.source) prev.match = 'both';
        if (hit.source === 'meaning') prev.similarity = hit.score;
      }
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

function log(msg: string, e: unknown) {
  console.warn(JSON.stringify({ level: 'warn', msg, error: String(e) }));
}

function logAndEmpty(e: unknown): null {
  log('meaning search unavailable, using keyword only', e);
  return null;
}
