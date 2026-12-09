import type { z } from 'zod';
import { HubError } from '../core/errors';
import type { HubContext } from '../env';
import { executeTool } from '../tools/execute';
import { toolByName, toolList, type AnyTool } from '../tools/registry';

const MAX_BODY_BYTES = 16 * 1024;

/** Walk past optional/default wrappers to the underlying zod type name. */
function baseType(schema: z.ZodType): string {
  let s = schema as unknown as { _zod: { def: { type: string; innerType?: unknown } } };
  while ((s._zod.def.type === 'optional' || s._zod.def.type === 'default') && s._zod.def.innerType) {
    s = s._zod.def.innerType as typeof s;
  }
  return s._zod.def.type;
}

/** GET query strings are all text; coerce by the declared field type. */
function coerceQuery(tool: AnyTool, query: URLSearchParams): Record<string, unknown> {
  const shape = tool.input.shape as Record<string, z.ZodType>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of query) {
    if (key === 'format') continue;
    const field = shape[key];
    if (!field) {
      out[key] = value; // let validation report the unknown field
      continue;
    }
    const type = baseType(field);
    out[key] = type === 'number' && value.trim() !== '' && !isNaN(Number(value)) ? Number(value) : type === 'boolean' ? value === 'true' || value === '1' : value;
  }
  return out;
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HubError('payload_too_large', `Request body is over ${MAX_BODY_BYTES / 1024} KB.`);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HubError('validation_error', 'The request body is not valid JSON.', {
      hint: 'Send a JSON object with Content-Type: application/json.',
    });
  }
}

/** POST /api/v1/<tool> (all tools) and GET /api/v1/<tool>?... (read-only tools). */
export async function handleRest(request: Request, toolName: string, ctx: HubContext): Promise<Response> {
  const tool = toolByName.get(toolName);
  if (!tool) {
    throw new HubError('unknown_tool', `There is no endpoint /api/v1/${toolName}.`, {
      hint: `Available: ${toolList.map((t) => t.name).join(', ')}. See /openapi.json.`,
    });
  }
  const url = new URL(request.url);
  let input: unknown;
  if (request.method === 'POST') input = await readBody(request);
  else if (request.method === 'GET' && tool.readOnly) input = coerceQuery(tool, url.searchParams);
  else {
    throw new HubError('method_not_allowed', `${request.method} is not supported for ${tool.name}.`, {
      hint: tool.readOnly ? 'Use GET with query parameters or POST with a JSON body.' : 'Use POST with a JSON body.',
    });
  }

  const out = await executeTool(ctx, tool, input);
  if (url.searchParams.get('format') === 'text') {
    return new Response(out.text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return Response.json({ ok: true, tool: tool.name, result: out.data, summary: out.text });
}
