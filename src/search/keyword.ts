import { seenByTopic } from '../core/visibility';
import type { SearchHit, SearchIndex, SearchQuery } from './types';

const STOPWORDS = new Set(
  'a an and are as at be by for from has have i in is it its of on or that the this to was were will with my me we our you your'.split(' '),
);

/**
 * Turn free text into a safe FTS5 query: each term quoted (so FTS syntax in
 * user input can't break the query), OR-ed together, and ranked by bm25.
 */
export function ftsQuery(q: string): string | null {
  const terms = [...new Set(q.toLowerCase().match(/[a-z0-9]+/g) ?? [])]
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .slice(0, 12);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/** SQLite FTS5 over memories.fact/topic, with porter stemming. Always available. */
export class KeywordIndex implements SearchIndex {
  readonly name = 'keyword';
  constructor(private readonly db: D1Database) {}

  async search({ q, topic, limit, includeInactive, viewer }: SearchQuery): Promise<SearchHit[]> {
    const match = ftsQuery(q);
    if (!match) return [];
    const where = ['memories_fts MATCH ?1'];
    const params: unknown[] = [match];
    if (!includeInactive) where.push('m.active = 1');
    if (topic) {
      params.push(topic);
      where.push(`m.topic = ?${params.length}`);
    }
    if (viewer) {
      params.push(viewer);
      where.push(seenByTopic('m', `?${params.length}`));
    }
    params.push(limit);
    const { results } = await this.db
      .prepare(
        `SELECT m.id AS id, bm25(memories_fts, 3.0, 1.0) AS rank
           FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
          WHERE ${where.join(' AND ')}
          ORDER BY rank LIMIT ?${params.length}`,
      )
      .bind(...params)
      .all<{ id: string; rank: number }>();
    // bm25 is "lower is better" and negative; flip so higher is better.
    return results.map((r) => ({ id: r.id, score: -r.rank, source: 'keyword' as const }));
  }

  // The FTS table is maintained by triggers inside the same write.
  async index(): Promise<void> {}
  async remove(): Promise<void> {}
}
