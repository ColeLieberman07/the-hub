import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { admin } from './admin/routes';
import { resolveAgentKey } from './auth/keys';
import { acceptInvite, readInvite, resolveLogin } from './auth/login';
import { HubError, toHubError } from './core/errors';
import { readSchema, type Schema } from './core/schema';
import { iso } from './core/util';
import type { Caller, Env, HubContext } from './env';
import { handleMcp, SERVER_VERSION } from './transport/mcp';
import { openApiDocument } from './transport/openapi';
import { handleRest } from './transport/rest';
import { toolList } from './tools/registry';
import { oauthPublic } from './email/routes';
import { syncAllAuto } from './email/sync';
import { drainCrmWrites } from './crm';

type AppEnv = { Bindings: Env; Variables: { ctx: HubContext } };

const app = new Hono<AppEnv>();

// ── helpers ─────────────────────────────────────────────────────────────────

function makeCtx(c: Context<AppEnv>, { caller, team, events, crm }: Schema & { caller: Caller }): HubContext {
  return {
    env: c.env,
    caller,
    team,
    events,
    crm,
    now: Date.now(),
    waitUntil: (p) => c.executionCtx.waitUntil(p.catch((e) => console.error(JSON.stringify({ level: 'error', msg: 'background task failed', error: String(e) })))),
  };
}

function errorResponse(err: HubError): Response {
  const headers: Record<string, string> = {};
  if (err.code === 'rate_limited') headers['Retry-After'] = '60';
  return Response.json({ ok: false, error: err.toBody() }, { status: err.status, headers });
}

function presentedKey(c: Context<AppEnv>): string | null {
  const header = c.req.header('x-hub-key');
  if (header) return header.trim();
  const auth = c.req.header('authorization');
  if (auth?.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return null;
}

async function requireAgent(c: Context<AppEnv>, key: string | null): Promise<HubContext> {
  const who = await resolveAgentKey(c.env, key);
  if (!who) {
    throw new HubError('unauthorized', key ? 'That hub key is not valid.' : 'Missing hub key.', {
      hint: 'Send your platform key in the x-hub-key header (or Authorization: Bearer), or connect MCP clients to /mcp/<key>.',
    });
  }
  const ctx = makeCtx(c, who);
  if (c.env.RL_ALL) {
    const { success } = await c.env.RL_ALL.limit({ key: who.caller.keyId });
    if (!success) {
      throw new HubError('rate_limited', 'Too many requests from this key (limit: 120 per minute).', { hint: 'Wait a minute and retry. Use briefing instead of many small reads.' });
    }
  }
  return ctx;
}

/**
 * Serve one agent request and report how long it took: one JSON log line per
 * request (Workers Logs / wrangler tail) and a Server-Timing header.
 * auth = key check + request rate limit; per tool: rl = write limit, run = the tool.
 */
async function timed(c: Context<AppEnv>, via: 'mcp' | 'rest', key: string | null, handle: (ctx: HubContext) => Promise<Response>): Promise<Response> {
  const t0 = performance.now();
  let ctx: HubContext | null = null;
  let authMs = 0;
  let res: Response;
  try {
    ctx = await requireAgent(c, key);
    ctx.timings = [];
    authMs = Math.round(performance.now() - t0);
    res = await handle(ctx);
  } catch (e) {
    res = errorResponse(toHubError(e));
  }
  const totalMs = Math.round(performance.now() - t0);
  const tools = ctx?.timings ?? [];
  console.log(
    JSON.stringify({
      level: 'info',
      msg: 'request',
      via,
      agent: ctx?.caller.agent ?? null,
      tools: tools.map((t) => t.tool),
      outcome: tools.find((t) => t.outcome !== 'ok')?.outcome ?? (res.ok ? 'ok' : `http_${res.status}`),
      status: res.status,
      total_ms: totalMs,
      auth_ms: authMs,
      calls: tools,
    }),
  );
  const timing = [`total;dur=${totalMs}`, `auth;dur=${authMs}`, ...tools.flatMap((t, i) => [`${t.tool.replace(/\W/g, '_')}${i || ''};desc="${t.outcome}";dur=${t.run_ms}`, ...(t.rl_ms ? [`rl${i || ''};dur=${t.rl_ms}`] : [])])];
  const out = new Response(res.body, res);
  out.headers.set('Server-Timing', timing.join(', '));
  out.headers.append('Access-Control-Expose-Headers', 'Server-Timing');
  return out;
}

// ── global ──────────────────────────────────────────────────────────────────

app.onError((err) => errorResponse(toHubError(err)));

app.use('/api/v1/*', cors({ origin: '*', allowHeaders: ['content-type', 'x-hub-key', 'authorization'], allowMethods: ['GET', 'POST', 'OPTIONS'], maxAge: 86400 }));
app.use('/mcp', cors({ origin: '*', allowHeaders: ['content-type', 'x-hub-key', 'authorization', 'mcp-protocol-version', 'mcp-session-id'], exposeHeaders: ['mcp-session-id'], allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'] }));
app.use('/mcp/*', cors({ origin: '*', allowHeaders: ['content-type', 'mcp-protocol-version', 'mcp-session-id'], exposeHeaders: ['mcp-session-id'], allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'] }));

// ── public ──────────────────────────────────────────────────────────────────

app.get('/health', (c) => c.json({ ok: true, service: 'the-hub', version: SERVER_VERSION, tools: toolList.map((t) => t.name), time: new Date().toISOString() }));

app.get('/openapi.json', (c) => c.json(openApiDocument(new URL(c.req.url).origin), 200, { 'cache-control': 'public, max-age=300' }));

// ── MCP (streamable HTTP) ───────────────────────────────────────────────────

// Clients that can send headers (n8n MCP node, Claude with header beta, local agents).
app.all('/mcp', (c) => timed(c, 'mcp', presentedKey(c), (ctx) => handleMcp(c.req.raw, ctx)));

// Clients that can't (Claude custom connectors, ChatGPT developer mode): key in the path.
app.all('/mcp/:key', (c) => timed(c, 'mcp', c.req.param('key'), (ctx) => handleMcp(c.req.raw, ctx)));

// ── REST ────────────────────────────────────────────────────────────────────

app.get('/api/v1', (c) =>
  c.json({ ok: true, tools: toolList.map((t) => ({ name: t.name, method: t.readOnly ? 'GET|POST' : 'POST', path: `/api/v1/${t.name}`, read_only: t.readOnly })), openapi: '/openapi.json' }),
);
app.on(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], '/api/v1/:tool', (c) => timed(c, 'rest', presentedKey(c), (ctx) => handleRest(c.req.raw, c.req.param('tool'), ctx)));

// ── Dashboard API ───────────────────────────────────────────────────────────

app.use('/api/admin/*', async (c, next) => {
  const auth = c.req.header('authorization');
  const key = auth?.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
  if (!c.env.DASHBOARD_KEY) throw new HubError('forbidden', 'The dashboard is disabled: DASHBOARD_KEY is not set.', { hint: 'Run: wrangler secret put DASHBOARD_KEY' });
  const who = await resolveLogin(c.env, key);
  if (!who) throw new HubError('unauthorized', 'Invalid dashboard key.', { hint: 'Sign in again with the dashboard key.' });
  c.set('ctx', makeCtx(c, who));
  await next();
  c.header('cache-control', 'no-store');
});
app.route('/api/admin', admin);

// ── Accepting an invite (public: the one-time token is the credential) ──────

async function inviteRequest(c: Context<AppEnv>): Promise<{ token: string; handle?: string; name?: string }> {
  const ip = c.req.header('cf-connecting-ip') ?? 'local';
  if (c.env.RL_WRITE && !(await c.env.RL_WRITE.limit({ key: `join:${ip}` })).success) throw new HubError('rate_limited', 'Too many attempts.', { hint: 'Wait a minute and try again.' });
  if (!(await readSchema(c.env.DB)).team) throw new HubError('not_configured', 'Team mode is not set up on this hub.');
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : undefined);
  c.header('cache-control', 'no-store');
  return { token: text(b?.token) ?? '', handle: text(b?.handle), name: text(b?.name) };
}

app.post('/api/join/check', async (c) => {
  const invite = await readInvite(c.env, (await inviteRequest(c)).token, Date.now());
  return c.json({ ok: true, for_user: invite.for_user, expires_at: iso(invite.expires_at) });
});

/** { token, handle, name? } → the personal dashboard key, shown once. */
app.post('/api/join', async (c) => {
  const { token, ...input } = await inviteRequest(c);
  return c.json({ ok: true, ...(await acceptInvite(c.env, token, Date.now(), input)) });
});

// ── OAuth callbacks (email capture) ─────────────────────────────────────────

app.route('/oauth', oauthPublic);

// ── fallbacks ───────────────────────────────────────────────────────────────

app.all('/api/*', () => {
  throw new HubError('not_found', 'No such API route.', { hint: 'Agent tools live under /api/v1/<tool>; see /openapi.json.' });
});

// Anything else is the dashboard (assets normally answer before the Worker runs).
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  /** Hourly cron: sync email connections set to automatic (manual-only is the default), and send due CRM writes. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p.catch((e) => console.error(JSON.stringify({ level: 'error', msg: 'background task failed', error: String(e) }))));
    ctx.waitUntil(syncAllAuto(env, waitUntil));
    waitUntil(drainCrmWrites(env));
  },
} satisfies ExportedHandler<Env>;
