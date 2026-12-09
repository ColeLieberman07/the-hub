import { HubError } from './errors';

/**
 * A target names one item an agent acts on: verb:entity:item.
 * Lowercase letters, digits and single hyphens in each part. The entity is
 * the organization, person, product, place or project the item belongs to.
 *   apply:shopify:backend-intern-w27         (job search)
 *   book:air-canada:yyz-sfo-2027-03-14       (travel)
 *   email:acme-corp:jane-doe-intro           (sales outreach)
 *   research:arxiv:2403-01234                (research)
 *   buy:best-buy:sony-wh1000xm6              (purchases)
 *   publish:linkedin:launch-post             (content publishing)
 *   build:the-hub:log-many                   (project work)
 *   write:acme-corp:cover-letter                  (project work)
 */
const PART = '[a-z0-9]+(?:-[a-z0-9]+)*';
export const TARGET_PATTERN = new RegExp(`^${PART}:${PART}:${PART}$`);
export const TARGET_PATTERN_SOURCE = TARGET_PATTERN.source;
export const TARGET_EXAMPLE = 'book:air-canada:yyz-sfo-2027-03-14';
export const TARGET_EXAMPLES = [
  'apply:shopify:backend-intern-w27',
  'book:air-canada:yyz-sfo-2027-03-14',
  'email:acme-corp:jane-doe-intro',
  'research:arxiv:2403-01234',
  'buy:best-buy:sony-wh1000xm6',
  'publish:linkedin:launch-post',
  'build:the-hub:log-many',
  'write:acme-corp:cover-letter',
] as const;
const MAX_LENGTH = 120;

/** A best-effort suggestion so the model can fix its call in one step. */
function suggest(raw: string): string | undefined {
  const parts = raw
    .trim()
    .toLowerCase()
    .split(/[:/|]+/)
    .map((p) => p.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean);
  if (parts.length !== 3) return undefined;
  const candidate = parts.join(':');
  return TARGET_PATTERN.test(candidate) ? candidate : undefined;
}

export function assertTarget(raw: unknown, field = 'target'): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new HubError('invalid_target', 'A target is required.', {
      field,
      hint: 'Targets are verb:entity:item in lowercase with hyphens.',
      example: TARGET_EXAMPLE,
    });
  }
  if (raw.length <= MAX_LENGTH && TARGET_PATTERN.test(raw)) return raw;
  const suggestion = suggest(raw);
  throw new HubError('invalid_target', `"${raw.slice(0, MAX_LENGTH)}" is not a valid target.`, {
    field,
    hint:
      'Use exactly three parts, verb:entity:item, each lowercase letters/digits joined by single hyphens, ' +
      `max ${MAX_LENGTH} characters.` +
      (suggestion ? ` Did you mean "${suggestion}"?` : ''),
    example: suggestion ?? TARGET_EXAMPLE,
  });
}

/** Split a valid target into its parts. */
export function targetParts(target: string): { verb: string; entity: string; item: string } {
  const [verb = '', entity = '', item = ''] = target.split(':');
  return { verb, entity, item };
}
