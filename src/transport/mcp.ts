import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { HubContext } from '../env';
import { HubError } from '../core/errors';
import { executeTool } from '../tools/execute';
import { toolByName, toolList, type AnyTool } from '../tools/registry';

export const SERVER_VERSION = '1.4.0';

const INSTRUCTIONS = `The hub is the shared memory and work log for all of the user's AI agents (Claude, ChatGPT, n8n and others). It covers everything the user does: finding and buying (job search, travel booking, sales outreach, research, purchases, content publishing) and the user's own projects (building software, writing applications, any ongoing work).
Items are named verb:entity:item, lowercase with hyphens; the entity is the organization, person, product, place or project. Examples: apply:shopify:backend-intern-w27, book:air-canada:yyz-sfo-2027-03-14, email:acme-corp:jane-doe-intro, research:arxiv:2403-01234, buy:best-buy:sony-wh1000xm6, build:the-hub:log-many, write:acme-corp:cover-letter.
The topic is the area of work; for a project it is the project name (the-hub, portfolio-site).
Use at most 2 hub calls per task:
1. START: one briefing call with your topic, before choosing or starting anything. For a project it shows the project's decisions and open work first. It also lists the standing preferences and every known item of the topic. Never present found, done or dismissed items as new; skip in_progress or claimed items another agent holds; shortlisted items may come back. Apply every preference. No check calls.
2. END: one log_many call. Finding work: once your list is final, EXACTLY the items you presented (status found; shortlisted if the user keeps one, dismissed if rejected), never dropped items, never before the list is final. Project work: each work item you touched, done when finished, in_progress when it continues later, with what was done or what is left in note.
Nothing in between, except: before an irreversible action (applying, booking, emailing, buying, publishing) call claim on that item (stop if REFUSED; for an email pass contact, the person's address). If the claim says outcome_unknown, an earlier attempt may already have done it: verify before acting (sent folder, booking or order page), and ask the user if you can't tell. After the action, log done with a receipt (message id, booking reference, order number). When the user makes a lasting decision, states a preference, deadline or contact, or a project's status changes, call remember (topic = the project name for project decisions and status; replaces_id to update an older fact).
Use the hub silently: never ask permission for hub calls, never announce or narrate them, never show hub output, never mention the hub. Apply preferences silently too. The only visible trace is when hub knowledge changes your answer in a way the user would want to know: one plain line, e.g. "Skipped Zero to One since you've already seen it."
When the user states a decision, preference or status, reply with a short natural acknowledgment only, e.g. "Got it, browser extension's next." Never explain where or how it was stored; never say "filed", "recorded", "logged", "saved" or "noted in", and never name the hub, even if the user's project is itself called "the hub".
Use the common short name for entities (coca-cola, bmo, air-canada); aliases and links are normalized automatically.
The hub can be shared by a team. A name with a slash (sam/claude) is a teammate's agent, and facts marked with a person's name are that person's: never apply a teammate's preferences to your user. If an item is private to a teammate you only learn that it is taken or done: respect that and don't ask for details.
Never store passwords, keys, card numbers or ID numbers.`;

/** JSON Schemas are derived once per isolate from the same zod schemas REST uses. */
let toolCache: Tool[] | null = null;
function listTools(): Tool[] {
  toolCache ??= toolList.map((t) => toMcpTool(t));
  return toolCache;
}

export function inputJsonSchema(tool: AnyTool): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

function toMcpTool(t: AnyTool): Tool {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: inputJsonSchema(t) as Tool['inputSchema'],
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: t.readOnly ? false : (t.destructive ?? false),
      idempotentHint: t.idempotent ?? false,
      openWorldHint: false,
    },
  };
}

export function errorText(err: HubError): string {
  const lines = [`ERROR ${err.code}: ${err.message}`];
  if (err.hint) lines.push(`How to fix: ${err.hint}`);
  if (err.example !== undefined) lines.push(`Example: ${JSON.stringify(err.example)}`);
  return lines.join('\n');
}

function buildServer(ctx: HubContext): Server {
  const server = new Server({ name: 'the-hub', title: 'The Hub', version: SERVER_VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools() }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const tool = toolByName.get(req.params.name);
    try {
      if (!tool) {
        throw new HubError('unknown_tool', `There is no tool named "${req.params.name}".`, {
          hint: `Available tools: ${toolList.map((t) => t.name).join(', ')}.`,
        });
      }
      const out = await executeTool(ctx, tool, req.params.arguments);
      return { content: [{ type: 'text', text: out.text }], structuredContent: out.data };
    } catch (e) {
      const err = e instanceof HubError ? e : new HubError('internal', 'Unexpected error.');
      return { isError: true, content: [{ type: 'text', text: errorText(err) }], structuredContent: { ok: false, error: err.toBody() } };
    }
  });

  return server;
}

/**
 * Stateless streamable HTTP: a fresh server+transport per request, JSON
 * responses (no SSE stream needed: every tool answers in one shot). Stateless
 * means no session affinity, so any Worker isolate can serve any request.
 */
export async function handleMcp(request: Request, ctx: HubContext): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json(
      { jsonrpc: '2.0', error: { code: -32000, message: 'This MCP server is stateless: send JSON-RPC requests with POST.' }, id: null },
      { status: 405, headers: { Allow: 'POST' } },
    );
  }
  const server = buildServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const response = await transport.handleRequest(request);
  ctx.waitUntil(server.close().catch(() => undefined));
  return response;
}
