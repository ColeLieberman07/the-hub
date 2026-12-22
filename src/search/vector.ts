import type { SearchHit, SearchIndex, SearchQuery } from './types';

export const EMBEDDING_MODEL = '@cf/baai/bge-small-en-v1.5'; // 384 dims, free on Workers AI
const MIN_SIMILARITY = 0.6; // below this, matches are mostly noise for bge-small

/**
 * Meaning-based search: Workers AI embeddings + Vectorize (cosine).
 * Only active memories are kept in the index; inactive ones are removed.
 * Vectorize is eventually consistent (new vectors appear after a few seconds),
 * which is why near-duplicate detection also consults the keyword index.
 */
export class VectorIndex implements SearchIndex {
  readonly name = 'meaning';
  private cache = new Map<string, number[]>();

  constructor(
    private readonly ai: Ai,
    private readonly vectors: VectorizeIndex,
  ) {}

  async embed(text: string): Promise<number[]> {
    const hit = this.cache.get(text);
    if (hit) return hit;
    const out = (await this.ai.run(EMBEDDING_MODEL, { text: [text] })) as { data?: number[][] };
    const vec = out.data?.[0];
    if (!vec?.length) throw new Error('embedding model returned no vector');
    this.cache.set(text, vec);
    return vec;
  }

  async search({ q, topic, limit, viewer }: SearchQuery): Promise<SearchHit[]> {
    const vector = await this.embed(q);
    const res = await this.vectors.query(vector, {
      // The index holds the whole team's facts and D1 drops the private ones afterwards, so ask for more.
      topK: viewer ? 50 : Math.min(Math.max(limit * 2, 10), 50),
      returnMetadata: 'none',
      returnValues: false,
    });
    const hits = res.matches
      .filter((m) => m.score >= MIN_SIMILARITY)
      .map((m) => ({ id: m.id, score: m.score, source: 'meaning' as const }));
    // Topic filtering happens against D1 rows later; Vectorize metadata
    // filters would need a metadata index, and our data volume doesn't.
    void topic;
    return hits;
  }

  async index(memory: { id: string; fact: string; topic: string; kind: string }): Promise<void> {
    // Embed the bare fact so similarity against a new fact (near-duplicate check) is like-for-like.
    const values = await this.embed(memory.fact);
    await this.vectors.upsert([{ id: memory.id, values, metadata: { topic: memory.topic, kind: memory.kind } }]);
  }

  /** Batched variant: one embedding call and one upsert per 50 memories (free plan allows 50 subrequests). */
  async indexMany(memories: Array<{ id: string; fact: string; topic: string; kind: string }>): Promise<void> {
    for (let i = 0; i < memories.length; i += 50) {
      const chunk = memories.slice(i, i + 50);
      const out = (await this.ai.run(EMBEDDING_MODEL, { text: chunk.map((m) => m.fact) })) as { data?: number[][] };
      if (!out.data || out.data.length !== chunk.length) throw new Error('embedding batch size mismatch');
      await this.vectors.upsert(chunk.map((m, j) => ({ id: m.id, values: out.data![j]!, metadata: { topic: m.topic, kind: m.kind } })));
    }
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length) await this.vectors.deleteByIds(ids);
  }
}
