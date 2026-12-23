import type { HubContext } from '../env';
import { fromZodIssues, HubError, toHubError } from '../core/errors';
import { recordEvent } from '../core/events';
import type { AnyTool, ToolOutput } from './registry';

/**
 * The one path every tool call takes, whichever transport it arrived on:
 * write rate limit → validate → run → record that the agent was seen.
 * Throws HubError; transports decide how to present it.
 */
export async function executeTool(ctx: HubContext, tool: AnyTool, rawInput: unknown): Promise<ToolOutput> {
  const t0 = performance.now();
  const timing = { tool: tool.name, outcome: 'ok', rl_ms: 0, run_ms: 0 };
  (ctx.timings ??= []).push(timing);
  try {
    if (!tool.readOnly) await enforceWriteLimit(ctx);
    const t1 = performance.now();
    timing.rl_ms = Math.round(t1 - t0);

    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) throw fromZodIssues(parsed.error.issues, tool.example);

    const out = await tool.run(ctx, parsed.data);
    timing.run_ms = Math.round(performance.now() - t1);
    if (tool.audit.records === 'call') {
      await recordEvent(ctx, { kind: tool.audit.kind, outcome: 'ok', ...tool.audit.event?.(parsed.data as Record<string, unknown>, out.data) });
    }
    ctx.waitUntil(touchAgent(ctx, tool.name));
    return out;
  } catch (err) {
    const hubErr = toHubError(err);
    timing.outcome = hubErr.code;
    if (!timing.run_ms) timing.run_ms = Math.max(0, Math.round(performance.now() - t0) - timing.rl_ms);
    throw hubErr;
  }
}

async function enforceWriteLimit(ctx: HubContext): Promise<void> {
  const limiter = ctx.env.RL_WRITE;
  if (!limiter) return;
  const { success } = await limiter.limit({ key: `write:${ctx.caller.keyId}` });
  if (!success) {
    throw new HubError('rate_limited', 'Too many write calls from this key (limit: 30 per minute).', {
      hint: 'Wait a minute before writing again. Batch related facts into fewer, better remember calls.',
    });
  }
}

/** Last-seen tracking for the dashboard chips, written at most every 20s per agent per isolate. */
const lastTouch = new Map<string, number>();
async function touchAgent(ctx: HubContext, toolName: string): Promise<void> {
  const prev = lastTouch.get(ctx.caller.agent) ?? 0;
  if (ctx.now - prev < 20_000) return;
  lastTouch.set(ctx.caller.agent, ctx.now);
  try {
    await ctx.env.DB.prepare(
      `INSERT INTO agent_seen (agent, key_fp, last_seen_at, last_tool) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(agent) DO UPDATE SET key_fp = excluded.key_fp, last_seen_at = excluded.last_seen_at, last_tool = excluded.last_tool`,
    )
      .bind(ctx.caller.agent, ctx.caller.keyId, ctx.now, toolName)
      .run();
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'agent_seen write failed', error: String(e) }));
  }
}
