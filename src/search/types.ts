/**
 * The search port. Tools depend only on this interface, so ranking strategies
 * (keyword, embeddings, a future reranker) can change without touching the
 * tool interface.
 */
export interface SearchHit {
  id: string;
  score: number; // higher is better; comparable only within one source
  source: 'keyword' | 'meaning';
}

export interface SearchQuery {
  q: string;
  topic?: string;
  limit: number;
  /** Include inactive (replaced/forgotten) facts. Only the keyword index holds them. */
  includeInactive?: boolean;
  /** Only facts this person may see. Unset on a database without teams. */
  viewer?: string;
}

export interface SearchIndex {
  readonly name: string;
  search(query: SearchQuery): Promise<SearchHit[]>;
  /** Called after a memory becomes active. May be async/eventually consistent. */
  index(memory: { id: string; fact: string; topic: string; kind: string }): Promise<void>;
  /** Called after a memory becomes inactive. */
  remove(ids: string[]): Promise<void>;
}

export interface RankedHit {
  id: string;
  score: number;
  match: 'keyword' | 'meaning' | 'both';
  similarity?: number; // cosine similarity from the meaning index, if it matched
}
