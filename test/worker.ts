// The real Worker plus a starting gate for race tests. A request with an
// x-test-gate: <id>/<n> header does its lookups as usual, then waits before its
// write until n requests with the same id got that far. So all n have seen "free"
// and only the database transaction can pick the winner. Never deployed.
import hub from '../src/index';
import type { Env } from '../src/env';

const arrived = new Map<string, number>();

function gated(db: D1Database, id: string, n: number): D1Database {
  let batches = 0;
  return {
    prepare: (sql: string) => db.prepare(sql),
    async batch(stmts: D1PreparedStatement[]) {
      // Batch 1 resolves names (aliases, links, contacts); batch 2 is the claim or log.
      if (++batches === 2) {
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

export default {
  ...hub,
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const gate = req.headers.get('x-test-gate')?.split('/');
    return hub.fetch(req, gate ? { ...env, DB: gated(env.DB, gate[0]!, Number(gate[1])) } : env, ctx);
  },
};
