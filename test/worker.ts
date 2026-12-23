// The real Worker plus three things for tests. Never deployed.
//
// 1. A starting gate for race tests. A request with an x-test-gate: <id>/<n>[/<batch>]
//    header does its lookups as usual, then waits before its write (its 2nd database batch
//    unless <batch> says otherwise) until n requests with the same id got that far. So all n
//    have seen "free" and only the database transaction can pick the winner.
// 2. POST /test/sql: a list of [sql, ...params] as one real D1 batch.
// 3. With FAKE_VECTORS set, a stand-in for Workers AI and Vectorize that knows nothing about
//    people or privacy, like the real ones.
//    GET /api/test/queries: D1 queries made since the last call.
// 4. With SEAMS set, one of everything that can be added to the hub (seams.ts).
// 5. With FAKE_SF set, an in-memory Salesforce (fake-salesforce.ts). GET /api/test/sf reads it,
//    POST changes it ({reset: true} clears it first), POST /api/test/cron runs the hourly send.
import hub from '../src/index';
import type { Env } from '../src/env';
import { addSeams, connectorCalls } from './seams';
import { drainCrmWrites } from '../src/crm';
import { forgetSessions, transport } from '../src/crm/salesforce';
import { fake, fakeSalesforce, resetFake, type FakeState } from './fake-salesforce';

const arrived = new Map<string, number>();

/** D1 queries since the last GET /api/test/queries. D1 counts a batch as one. */
let queries = 0;

function counted(db: D1Database): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const run = (method: 'first' | 'all' | 'run' | 'raw') => (...args: unknown[]) => (queries++, (stmt[method] as (...a: unknown[]) => unknown).apply(stmt, args));
    const out = { bind: (...args: unknown[]) => wrap(stmt.bind(...args)), first: run('first'), all: run('all'), run: run('run'), raw: run('raw') } as unknown as D1PreparedStatement;
    real.set(out, stmt);
    return out;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (stmts: D1PreparedStatement[]) => (queries++, db.batch(stmts.map((s) => real.get(s)!))),
  } as unknown as D1Database;
}

function gated(db: D1Database, id: string, n: number, at: number): D1Database {
  let batches = 0;
  return {
    prepare: (sql: string) => db.prepare(sql),
    async batch(stmts: D1PreparedStatement[]) {
      if (++batches === at) {
        arrived.set(id, (arrived.get(id) ?? 0) + 1);
        for (let i = 0; arrived.get(id)! < n; i++) {
          if (i > 2000) throw new Error(`gate ${id}: only ${arrived.get(id)}/${n} requests arrived`);
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      return db.batch(stmts);
    },
  } as unknown as D1Database;
}

/** Bag-of-words embedding: texts that share words are close. */
function embed(text: string): number[] {
  const v = new Array<number>(384).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 7;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 384;
    v[h]! += 1;
  }
  const len = Math.hypot(...v) || 1;
  return v.map((x) => x / len);
}
const stored = new Map<string, number[]>();
const fakes = {
  AI: { run: async (_model: string, { text }: { text: string[] }) => ({ data: text.map(embed) }) },
  VECTORS: {
    upsert: async (vs: Array<{ id: string; values: number[] }>) => vs.forEach((v) => stored.set(v.id, v.values)),
    deleteByIds: async (ids: string[]) => ids.forEach((id) => stored.delete(id)),
    query: async (q: number[], { topK }: { topK: number }) => ({
      matches: [...stored].map(([id, v]) => ({ id, score: v.reduce((sum, x, i) => sum + x * q[i]!, 0) })).sort((a, b) => b.score - a.score).slice(0, topK),
    }),
  },
};

export default {
  ...hub,
  async fetch(req: Request, env: Env & { FAKE_VECTORS?: string; SEAMS?: string; FAKE_SF?: string }, ctx: ExecutionContext) {
    if (env.SEAMS) addSeams();
    if (env.FAKE_SF) transport.fetch = fakeSalesforce;
    if (new URL(req.url).pathname === '/api/test/sf') {
      if (req.method === 'POST') {
        const { reset, ...patch } = (await req.json()) as Partial<FakeState> & { reset?: boolean };
        if (reset) {
          resetFake();
          forgetSessions();
        }
        Object.assign(fake, patch);
      }
      return Response.json(fake);
    }
    if (new URL(req.url).pathname === '/api/test/cron') {
      await drainCrmWrites(env);
      return Response.json({ ok: true });
    }
    if (new URL(req.url).pathname === '/api/test/connector') return Response.json(connectorCalls);
    if (new URL(req.url).pathname === '/api/test/sql') {
      const list = (await req.json()) as Array<[string, ...unknown[]]>;
      try {
        const out = await env.DB.batch(list.map(([sql, ...params]) => env.DB.prepare(sql).bind(...params)));
        return Response.json({ ok: true, results: out.map((r) => r.results) });
      } catch (e) {
        return Response.json({ ok: false, error: String(e) }, { status: 500 });
      }
    }
    if (new URL(req.url).pathname === '/api/test/queries') {
      const n = queries;
      queries = 0;
      return Response.json({ queries: n });
    }
    if (env.FAKE_VECTORS) env = { ...env, ...fakes } as unknown as Env;
    const gate = req.headers.get('x-test-gate')?.split('/');
    const db = gate ? gated(env.DB, gate[0]!, Number(gate[1]), Number(gate[2] ?? 2)) : env.DB;
    return hub.fetch(req, { ...env, DB: env.SEAMS || env.FAKE_SF ? counted(db) : db }, ctx);
  },
};
