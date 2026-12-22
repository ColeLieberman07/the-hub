/**
 * One error shape for every transport. Messages are written for the calling
 * model: what went wrong, how to fix the call, and an example when useful.
 */
export type ErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'validation_error'
  | 'invalid_target'
  | 'sensitive_content'
  | 'not_found'
  | 'conflict'
  | 'claim_held'
  | 'not_holder'
  | 'rate_limited'
  | 'unknown_tool'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'not_configured'
  | 'upstream_error'
  | 'invalid_invite'
  | 'internal';

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  validation_error: 400,
  invalid_target: 400,
  sensitive_content: 422,
  not_found: 404,
  conflict: 409,
  claim_held: 409,
  not_holder: 409,
  rate_limited: 429,
  unknown_tool: 404,
  method_not_allowed: 405,
  payload_too_large: 413,
  not_configured: 412,
  upstream_error: 502,
  invalid_invite: 410,
  internal: 500,
};

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  hint?: string;
  field?: string;
  example?: unknown;
  details?: unknown;
}

export class HubError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly field?: string;
  readonly example?: unknown;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, extra: Omit<ErrorBody, 'code' | 'message'> = {}) {
    super(message);
    this.name = 'HubError';
    this.code = code;
    this.hint = extra.hint;
    this.field = extra.field;
    this.example = extra.example;
    this.details = extra.details;
  }

  get status(): number {
    return STATUS[this.code];
  }

  toBody(): ErrorBody {
    const body: ErrorBody = { code: this.code, message: this.message };
    if (this.hint) body.hint = this.hint;
    if (this.field) body.field = this.field;
    if (this.example !== undefined) body.example = this.example;
    if (this.details !== undefined) body.details = this.details;
    return body;
  }
}

/** Normalize anything thrown into a HubError without leaking internals. */
export function toHubError(err: unknown): HubError {
  if (err instanceof HubError) return err;
  console.error(JSON.stringify({ level: 'error', msg: 'unhandled', error: String(err), stack: (err as Error)?.stack }));
  return new HubError('internal', 'The hub hit an unexpected error. The call was not applied.', {
    hint: 'Retry once. If it keeps failing, report it to the hub owner.',
  });
}

/** Turn a zod issue list into one actionable validation error. */
export function fromZodIssues(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
  example?: unknown,
): HubError {
  const first = issues[0];
  const field = first?.path.map(String).join('.') || undefined;
  const all = issues.map((i) => `${i.path.map(String).join('.') || '(input)'}: ${i.message}`).join('; ');
  return new HubError('validation_error', `Invalid arguments: ${all}.`, {
    field,
    hint: 'Fix the listed field(s) and call again.',
    example,
  });
}
