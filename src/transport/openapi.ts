import { toolList } from '../tools/registry';
import { inputJsonSchema, SERVER_VERSION } from './mcp';

/** OpenAPI 3.1 for n8n, Zapier and any HTTP client, generated from the tool registry. */
export function openApiDocument(origin: string): Record<string, unknown> {
  const paths: Record<string, unknown> = {};

  for (const tool of toolList) {
    const schema = inputJsonSchema(tool);
    const responses = {
      '200': { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/Success' } }, 'text/plain': { schema: { type: 'string' } } } },
      '400': { $ref: '#/components/responses/Error' },
      '401': { $ref: '#/components/responses/Error' },
      '409': { $ref: '#/components/responses/Error' },
      '422': { $ref: '#/components/responses/Error' },
      '429': { $ref: '#/components/responses/Error' },
    };
    const formatParam = { name: 'format', in: 'query', required: false, description: 'Set to "text" for the compact plain-text rendering.', schema: { type: 'string', enum: ['text'] } };
    const entry: Record<string, unknown> = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        description: tool.description,
        tags: [tool.readOnly ? 'read' : 'write'],
        parameters: [formatParam],
        requestBody: { required: true, content: { 'application/json': { schema, example: tool.example } } },
        responses,
      },
    };
    if (tool.readOnly) {
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = new Set((schema.required as string[] | undefined) ?? []);
      entry.get = {
        operationId: `${tool.name}Get`,
        summary: `${tool.title} (GET)`,
        description: tool.description,
        tags: ['read'],
        parameters: [
          ...Object.entries(props).map(([name, s]) => ({ name, in: 'query', required: required.has(name), description: s.description, schema: { ...s, description: undefined } })),
          formatParam,
        ],
        responses,
      };
    }
    paths[`/api/v1/${tool.name}`] = entry;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'The Hub',
      version: SERVER_VERSION,
      description:
        'Shared memory and action log for AI agents on different platforms. Every tool is also available over MCP at /mcp. ' +
        'Authenticate with your platform key in the x-hub-key header. Errors share one shape: {ok:false, error:{code, message, hint, field, example}}.',
    },
    servers: [{ url: origin }],
    security: [{ HubKey: [] }],
    tags: [
      { name: 'read', description: 'Read-only: never changes hub state' },
      { name: 'write', description: 'Changes shared memory or the action log' },
    ],
    paths,
    components: {
      securitySchemes: { HubKey: { type: 'apiKey', in: 'header', name: 'x-hub-key' } },
      schemas: {
        Success: {
          type: 'object',
          required: ['ok', 'tool', 'result', 'summary'],
          properties: {
            ok: { const: true },
            tool: { type: 'string' },
            result: { type: 'object', additionalProperties: true, description: 'Structured result; shape depends on the tool.' },
            summary: { type: 'string', description: 'Compact plain-text rendering, ready to put in an LLM prompt.' },
          },
        },
        Error: {
          type: 'object',
          required: ['ok', 'error'],
          properties: {
            ok: { const: false },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', examples: ['validation_error', 'invalid_target', 'claim_held', 'sensitive_content', 'rate_limited'] },
                message: { type: 'string' },
                hint: { type: 'string', description: 'How to fix the call.' },
                field: { type: 'string' },
                example: { description: 'A valid value or call to copy.' },
                details: {},
              },
            },
          },
        },
      },
      responses: { Error: { description: 'Structured error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } },
    },
  };
}
