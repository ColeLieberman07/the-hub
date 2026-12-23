import { z } from 'zod';
import type { HubContext } from '../env';
import {
  alreadyDoneText,
  check,
  claim,
  DEFAULT_IN_PROGRESS_MINUTES,
  DEFAULT_TTL_MINUTES,
  log,
  logMany,
  LOG_STATUSES,
  MAX_LOG_MANY,
  MAX_IN_PROGRESS_MINUTES,
  MAX_TTL_MINUTES,
  MIN_TTL_MINUTES,
  recent,
  STATUSES,
  type ActionView,
} from '../core/actions';
import { briefing, renderBriefing } from '../core/briefing';
import { forget, KINDS, recall, remember, type MemoryView } from '../core/memory';
import { describeResolution, resolveTarget, resolveTargets, type ResolvedTarget } from '../core/resolve';
import { assertTarget, TARGET_EXAMPLE, TARGET_EXAMPLES, TARGET_PATTERN_SOURCE } from '../core/targets';
import { clip, relative } from '../core/util';

/**
 * The single tool registry. MCP, REST and OpenAPI are all generated from these
 * entries, so a tool is defined, validated and documented in exactly one place.
 * Descriptions are written for the model that reads them.
 */

export interface ToolOutput {
  data: Record<string, unknown>;
  text: string;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: S;
  readOnly: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  /** How what this tool does shows up in the audit, the dashboard feed and the weekly summary. */
  audit: ToolAudit;
  example: z.input<S>;
  run(ctx: HubContext, input: z.output<S>): Promise<ToolOutput>;
}

export interface ToolAudit {
  /** Event kind its writes appear as. Tools may share one. */
  kind: string;
  /** What a person calls that kind, e.g. "Work item". */
  label: string;
  category: 'work' | 'knowledge' | 'team' | 'admin' | 'other';
  /**
   * 'triggers': it writes actions or memories, which the database mirrors into events.
   * 'call': executeTool records one event per successful call (see `event`). 'none': it only reads.
   */
  records: 'triggers' | 'call' | 'none';
  /** The one-line description of an event of this kind, from its payload. */
  detail?: (payload: Record<string, unknown>) => string | null;
  /** The proof of a finished action, from its payload. */
  receipt?: (payload: Record<string, unknown>) => string | null;
  /** 'call' only: what to record. Return only what is safe to keep; raw input is never stored. */
  event?: (input: Record<string, unknown>, data: Record<string, unknown>) => { outcome?: string; subject?: string | null; topic?: string | null; payload?: Record<string, unknown> };
}

const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
/** Work items and shared facts: the kinds the database triggers write. */
const ITEM = { kind: 'item', label: 'Work item', category: 'work', detail: (p: Record<string, unknown>) => text(p.note), receipt: (p: Record<string, unknown>) => text(p.receipt) } as const;
const MEMORY = { kind: 'memory', label: 'Shared fact', category: 'knowledge', detail: (p: Record<string, unknown>) => text(p.fact) } as const;

function define<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

// ── shared field schemas ────────────────────────────────────────────────────

const target = z
  .string()
  .min(1)
  .max(120)
  .describe(
    `The item, as verb:entity:item in lowercase with hyphens. The entity is the organization, person, product, place or project it belongs to. ` +
      `Examples: ${TARGET_EXAMPLES.map((t) => `"${t}"`).join(', ')}. ` +
      'Use the common short name for the entity (coca-cola, bmo, air-canada); known aliases are normalized automatically. ' +
      `Pattern: ${TARGET_PATTERN_SOURCE}`,
  );

const topic = z
  .string()
  .min(1)
  .max(60)
  .describe('Short grouping slug for the area of work, e.g. "job-search", "travel", "purchases", or a project name like "the-hub". Reuse existing topics (briefing and recall show them).');

const itemUrl = z
  .string()
  .max(1000)
  .url()
  .describe(
    "The item's link, if it has one: a listing, booking page, product page, profile, article, post. Lets the hub recognize the same item " +
      'even when another agent named it differently.',
  );

const step = z
  .string()
  .max(40)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be lowercase letters/digits joined by hyphens, like "reminder-2"')
  .describe('Only for a deliberate repeat of an item that is already done, e.g. "reminder-2" or "follow-up-1". Omit it for a first attempt and for retries. Use the same step in claim and log.');

const contact = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be one email address')
  .describe('email:* items: the email address of the person being contacted. Always pass it when you know it: it stops two agents emailing the same person under different item names.');

const receipt = z
  .string()
  .max(500)
  .describe('Proof of a finished action, for status done: the sent-message id, booking reference, order number or confirmation link. Shown to any agent that tries the same action again. Never card or ID numbers.');

/** Validate format, then canonicalize entity alias and link. */
async function resolve(ctx: HubContext, raw: string, url?: string, note?: string, person?: string): Promise<ResolvedTarget> {
  return resolveTarget(ctx, assertTarget(raw), { url, note, contact: person });
}

function withResolution<T extends Record<string, unknown>>(data: T, r: ResolvedTarget): T & { resolution?: Omit<ResolvedTarget, 'url_key'> } {
  if (!r.entity_alias && !r.matched_url && !r.matched_contact) return data;
  const { url_key: _k, ...rest } = r;
  return { ...data, resolution: rest };
}

const memoryId = z.string().regex(/^m_[a-z0-9]{4,16}$/, 'must be a memory id like m_k3x9p2ab').describe('Memory id, e.g. "m_k3x9p2ab".');

// ── rendering helpers ───────────────────────────────────────────────────────

function memLine(m: MemoryView, now: number): string {
  const flags = [m.topic, m.kind, m.source_agent, relative(Date.parse(m.created_at), now)];
  if (!m.active) flags.push(m.replaced_by ? `replaced by ${m.replaced_by}` : 'forgotten');
  if (m.match) flags.push(`match: ${m.match}`);
  return `- [${m.id}] ${m.fact} (${flags.join(', ')})`;
}

function actionLine(a: ActionView, now: number): string {
  const note = a.note ? ` "${clip(a.note, 100)}"` : '';
  const topic = a.topic ? ` [${a.topic}]` : '';
  const proof = a.receipt ? ` receipt: ${clip(a.receipt, 100)}` : '';
  return `- #${a.id} ${a.status.toUpperCase().padEnd(11)} ${a.target}${a.step ? `#${a.step}` : ''}${topic}: ${a.agent}, ${relative(Date.parse(a.created_at), now)}${note}${proof}`;
}

function warningLines(warnings: Array<{ message: string; similar?: Array<{ id: string; fact: string; similarity: number }> }>): string[] {
  return warnings.flatMap((w) => [`WARNING: ${w.message}`, ...(w.similar ?? []).map((s) => `  similar: [${s.id}] ${s.fact} (similarity ${s.similarity})`)]);
}

// ── tools ───────────────────────────────────────────────────────────────────

export const tools = [
  define({
    name: 'briefing',
    audit: { ...ITEM, records: 'none' },
    title: 'Get hub briefing',
    description:
      'Call ONCE at the start of a task, with your topic, BEFORE choosing or starting anything. For a project topic (e.g. "the-hub") it ' +
      'shows the project\'s decisions and open work first. Then: the user\'s standing preferences (apply every one, silently), deadlines, ' +
      'facts, live holds, and one line per item already known for the topic, with its stage. Never present found, done or dismissed items ' +
      'as new; shortlisted items may come back; items held by another agent are hands off. No check calls needed afterwards. ' +
      'Topics: job-search, travel, purchases, or a project name.',
    input: z.object({
      topic: topic.optional().describe('The area or project you are working on, e.g. "travel" or "the-hub". Always pass it when you have one.'),
    }),
    readOnly: true,
    idempotent: true,
    example: { topic: 'travel' },
    async run(ctx, input) {
      const b = await briefing(ctx, input.topic);
      return { data: b as unknown as Record<string, unknown>, text: renderBriefing(b, ctx.now) };
    },
  }),

  define({
    name: 'remember',
    audit: { ...MEMORY, records: 'triggers' },
    title: 'Remember a fact',
    description:
      'Save one durable fact to the shared memory every connected agent reads. Call it when the user states a preference, makes a decision, ' +
      'mentions a deadline, shares a contact, when a project\'s status changes, or when you learn something other agents will need later. ' +
      'One sentence per call; split unrelated facts. kind: preference (how the user wants things done), decision (a choice that was made, ' +
      'e.g. a project design decision), deadline (a date something is due), contact (a person and how they relate), fact (anything else, ' +
      'including project status). For project decisions and status use the project name as topic (e.g. "the-hub"). ' +
      'If the fact UPDATES an existing one (new date, changed preference, new status), pass its id as replaces_id: the old version is kept ' +
      'as history and hidden from agents. Never store passwords, keys, card or ID numbers. ' +
      'Afterwards, reply to the user with a short natural acknowledgment only ("Got it, browser extension’s next."): never say it was ' +
      'stored, filed, recorded or logged, and never name the hub.',
    input: z.object({
      fact: z.string().min(3).max(300).describe('One self-contained sentence, readable without this conversation. E.g. "Prefer aisle seats and no red-eye flights.", "the-hub: briefing skips semantic search to stay under 50 ms." or "Jane Doe is the buyer at Acme Corp."'),
      topic,
      kind: z.enum(KINDS).describe('preference | decision | deadline | fact | contact'),
      replaces_id: memoryId.optional().describe('Id of the active fact this one supersedes. Omit for a brand-new fact.'),
    }),
    readOnly: false,
    example: { fact: 'Prefer aisle seats and no red-eye flights.', topic: 'travel', kind: 'preference' },
    async run(ctx, input) {
      const r = await remember(ctx, input);
      const head = r.stored
        ? `Stored [${r.memory.id}] ${r.memory.fact} (${r.memory.topic}, ${r.memory.kind}).${r.replaced ? ` Replaced [${r.replaced.id}], now kept as history.` : ''}`
        : `Not stored: identical to [${r.duplicate_of}].`;
      return { data: r as unknown as Record<string, unknown>, text: [head, ...warningLines(r.warnings)].join('\n') };
    },
  }),

  define({
    name: 'recall',
    audit: { ...MEMORY, records: 'none' },
    title: 'Search shared memory',
    description:
      'Look up facts in the shared memory. Use it when you need something specific the briefing didn\'t show: ' +
      'q searches by meaning and keywords ("who is our contact at Acme", "budget for the Lisbon trip"); topic filters to one group; ' +
      'with neither, returns the newest facts. Returns active facts only unless include_history is true (shows replaced and forgotten versions). ' +
      'If nothing matches, the response lists existing topics so you can retry.',
    input: z.object({
      topic: topic.optional(),
      q: z.string().max(200).optional().describe('What you are looking for, in plain words.'),
      include_history: z.boolean().optional().describe('Also return replaced/forgotten facts. Default false.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results, default 20.'),
    }),
    readOnly: true,
    idempotent: true,
    example: { q: 'contact at Acme Corp' },
    async run(ctx, input) {
      const r = await recall(ctx, input);
      const lines = r.memories.length
        ? [`${r.memories.length} fact(s) (search: ${r.search_mode}):`, ...r.memories.map((m) => memLine(m, ctx.now))]
        : [
            'No matching facts.',
            r.topics?.length ? `Existing topics: ${r.topics.map((t) => `${t.topic} (${t.count})`).join(', ')}` : 'The memory is empty.',
          ];
      return { data: r as unknown as Record<string, unknown>, text: lines.join('\n') };
    },
  }),

  define({
    name: 'forget',
    audit: { ...MEMORY, records: 'triggers' },
    title: 'Forget a fact',
    description:
      'Retire a fact that is wrong or no longer true, so other agents stop acting on it. It stays in the history (visible on the dashboard) ' +
      'but disappears from briefing and recall. To CHANGE a fact, prefer remember with replaces_id, which keeps the link between versions. ' +
      'Only forget facts the user asked to drop or that you know are false.',
    input: z.object({ id: memoryId }),
    readOnly: false,
    destructive: true,
    idempotent: true,
    example: { id: 'm_k3x9p2ab' },
    async run(ctx, input) {
      const r = await forget(ctx, input.id);
      return { data: r as unknown as Record<string, unknown>, text: r.forgotten ? `Forgot [${r.id}] ${r.fact}` : `[${r.id}] unchanged: ${r.note}` };
    },
  }),

  define({
    name: 'check',
    audit: { ...ITEM, records: 'none' },
    title: 'Check an item',
    description:
      'Full state and history of ONE item, just before an irreversible action on it (applying, booking, emailing, buying, publishing). ' +
      'Do not use it to screen candidates: briefing(topic) already lists every known item. Pass the item\'s url when you have it so the ' +
      'same item logged under another name is matched. Returns state (free, found, shortlisted, claimed, in_progress, expired, done, ' +
      'failed, dismissed, released, reopened), who, advice and history. check does not reserve anything: claim does.',
    input: z.object({ target, url: itemUrl.optional() }),
    readOnly: true,
    idempotent: true,
    example: { target: TARGET_EXAMPLE },
    async run(ctx, input) {
      const res = await resolve(ctx, input.target, input.url);
      const r = await check(ctx, res.target);
      const lines = [`${r.target}: ${r.state.toUpperCase()}${r.holder ? ` (${r.holder})` : ''}. ${r.advice}`];
      const note = describeResolution(res);
      if (note) lines.unshift(note);
      if (r.private) lines.push('This is private work of a teammate; no details are available.');
      if (r.receipt) lines.push(`Receipt: ${r.receipt}`);
      if (r.outcome_unknown) lines.push('OUTCOME UNKNOWN: an earlier attempt never logged a result. Verify whether it happened before acting.');
      if (r.steps) lines.push(...r.steps.map((s) => `Step ${s.step}: ${s.state.toUpperCase()}${s.holder ? ` (${s.holder})` : ''}${s.receipt ? ` receipt: ${s.receipt}` : ''}`));
      if (r.topic) lines.push(`Topic: ${r.topic}`);
      if (r.history.length) lines.push('History (newest first):', ...r.history.map((a) => actionLine(a, ctx.now)));
      return { data: withResolution(r as unknown as Record<string, unknown>, res), text: lines.join('\n') };
    },
  }),

  define({
    name: 'claim',
    audit: { ...ITEM, records: 'triggers' },
    title: 'Claim an item',
    description:
      'Reserve an item BEFORE an irreversible action on it (submit an application, book a flight, email a lead, buy a product, publish a ' +
      'post) so no other agent does the same thing. ' +
      'Atomic: if two agents claim at once, exactly one wins. If the response says REFUSED, another agent is on it or already finished it: ' +
      'stop and do not perform the action. Claims expire after ttl_minutes (default 30) if no outcome is logged; claiming a target you ' +
      'already hold renews it. ' +
      'If outcome_unknown is true, you hold the item but an earlier attempt (maybe your own, timed out) never logged a result: VERIFY BEFORE ' +
      'ACTING. Look in the sent folder, booking page or order history first; if it already happened, do not repeat it, log done with the receipt; ' +
      'if you cannot tell, ask the user. "ALREADY DONE" comes with the receipt of the first time. ' +
      'For emails pass contact. When finished, call log with done and a receipt, or failed (or in_progress for longer work). Your identity comes from your API key.',
    input: z.object({
      target,
      ttl_minutes: z.number().int().min(MIN_TTL_MINUTES).max(MAX_TTL_MINUTES).optional().describe(`How long to hold it, ${MIN_TTL_MINUTES}-${MAX_TTL_MINUTES}. Default ${DEFAULT_TTL_MINUTES}.`),
      note: z.string().max(280).optional().describe('What you are about to do, e.g. "booking economy, aisle seat, refundable fare".'),
      topic: topic.optional(),
      url: itemUrl.optional(),
      step: step.optional(),
      contact: contact.optional(),
    }),
    readOnly: false,
    example: { target: TARGET_EXAMPLE, ttl_minutes: 30, note: 'Booking economy, aisle seat, refundable fare', topic: 'travel' },
    async run(ctx, input) {
      const res = await resolve(ctx, input.target, input.url, input.note, input.contact);
      const r = await claim(ctx, { ...input, target: res.target, url: res.url, url_key: res.url_key });
      const text = [
        describeResolution(res),
        r.claimed
          ? `CLAIMED ${r.target}${r.step ? ` step ${r.step}` : ''}${r.renewed ? ' (renewed)' : ''} until ${r.expires_at}.${r.took_over_from ? ` Took over an expired claim from ${r.took_over_from}.` : ''} ${r.advice}`
          : `REFUSED ${r.target}: ${r.advice}`,
        r.already_done ? alreadyDoneText(r.already_done, ctx.now) : null,
        ...(r.connector_notes ?? []),
      ]
        .filter(Boolean)
        .join('\n');
      return { data: withResolution(r as unknown as Record<string, unknown>, res), text };
    },
  }),

  define({
    name: 'log',
    audit: { ...ITEM, records: 'triggers' },
    title: 'Log an item',
    description:
      'Record ONE item\'s stage. To record several items, use log_many (one call for the whole list) instead of calling log repeatedly. ' +
      'Items can be things found (a job, flight, product) or work items in a project (build:the-hub:log-many, write:acme-corp:cover-letter). ' +
      'Stages: found (presented to the user), shortlisted (the user wants to keep it), in_progress (being worked on; holds it from other ' +
      'agents), done (completed: applied, booked, sent, bought, published, built, written), failed (say why in note), dismissed (the user ' +
      'rejected it), released (giving up your hold). Log automatically and silently. Put key details (or what is left to do) in note, the ' +
      'link in url, and a topic (the project name for project work). "already found by <agent>" in the response means a duplicate. ' +
      'After an irreversible action, log done with a receipt (sent-message id, booking reference, order number). done is final: it can\'t be ' +
      'released, failed or redone. "ALREADY DONE" means it was done before; the first receipt is shown.',
    input: z.object({
      target,
      status: z.enum(LOG_STATUSES).describe('found | shortlisted | in_progress | done | failed | dismissed | released'),
      note: z
        .string()
        .max(500)
        .optional()
        .describe('Key details, e.g. "YYZ→SFO Mar 14, AC 755, C$412 refundable" or "Toronto hybrid, C$40/hr, deadline Jan 15" or "Sent intro, confirmation #A1234".'),
      topic: topic.optional(),
      url: itemUrl.optional(),
      ttl_minutes: z
        .number()
        .int()
        .min(MIN_TTL_MINUTES)
        .max(MAX_IN_PROGRESS_MINUTES)
        .optional()
        .describe(`in_progress only: how long to hold the item, default ${DEFAULT_IN_PROGRESS_MINUTES} (24h), max ${MAX_IN_PROGRESS_MINUTES} (7 days).`),
      receipt: receipt.optional(),
      step: step.optional(),
      contact: contact.optional(),
    }),
    readOnly: false,
    example: { target: TARGET_EXAMPLE, status: 'found', note: 'AC 755, C$412 refundable, aisle available', topic: 'travel', url: 'https://www.aircanada.com/booking/yyz-sfo' },
    async run(ctx, input) {
      const res = await resolve(ctx, input.target, input.url, input.note, input.contact);
      const r = await log(ctx, { ...input, target: res.target, url: res.url, url_key: res.url_key });
      const dup = r.already_found;
      const head = dup
        ? `ALREADY ${(dup.stage === 'done' || dup.stage === 'found') && (r.status === 'found' || r.status === 'done') ? 'FOUND' : dup.stage.toUpperCase().replace('_', ' ')} by ${dup.by} ${dup.ago}: ${r.target}${dup.note ? ` ("${clip(dup.note, 100)}")` : ''}. ${r.already_done ? 'Not done again; the repeat is' : 'Recorded again as'} event #${r.event_id}${r.state !== r.status ? `; the item stays ${r.state.toUpperCase()}` : ''}.`
        : `Logged ${r.status.toUpperCase().replace('_', ' ')} for ${r.target} (event #${r.event_id})${r.expires_at ? `, held until ${r.expires_at}` : ''}.`;
      const text = [describeResolution(res), head, r.receipt ? `Receipt: ${r.receipt}` : null, r.already_done ? alreadyDoneText(r.already_done, ctx.now) : null, ...warningLines(r.warnings.filter((w) => w.code !== 'already_found'))].filter(Boolean).join('\n');
      return { data: withResolution(r as unknown as Record<string, unknown>, res), text };
    },
  }),

  define({
    name: 'log_many',
    audit: { ...ITEM, records: 'triggers' },
    title: 'Log a list of items',
    description:
      'Record all items of a task in ONE call, at the end. Same rules as log, all items in one transaction. Finding work: after your list ' +
      'is final, EXACTLY the items you presented (found; shortlisted if the user keeps one, dismissed if rejected; done after an ' +
      'irreversible action), never items you dropped. Project work: each work item you touched (e.g. build:the-hub:log-many), done when ' +
      'finished or in_progress when it continues, with what was done or what is left in note. Log automatically, without asking the user ' +
      'and without mentioning it. topic at the top applies to every item that has none. Up to ' + MAX_LOG_MANY + ' items. ' +
      'The response has one line per item: logged, ALREADY known (a duplicate), or REFUSED (held by another agent).',
    input: z.object({
      topic: topic.optional().describe('Default topic for every item, e.g. "travel".'),
      items: z
        .array(
          z.object({
            target,
            status: z.enum(LOG_STATUSES).describe('found | shortlisted | in_progress | done | failed | dismissed | released'),
            note: z.string().max(500).optional().describe('Key details, e.g. "AC 755, C$412 refundable".'),
            topic: topic.optional(),
            url: itemUrl.optional(),
            ttl_minutes: z.number().int().min(MIN_TTL_MINUTES).max(MAX_IN_PROGRESS_MINUTES).optional().describe('in_progress only.'),
            receipt: receipt.optional(),
            step: step.optional(),
            contact: contact.optional(),
          }),
        )
        .min(1)
        .max(MAX_LOG_MANY)
        .describe('The items, one entry each.'),
    }),
    readOnly: false,
    example: {
      topic: 'travel',
      items: [
        { target: TARGET_EXAMPLE, status: 'found', note: 'AC 755, C$412 refundable', url: 'https://www.aircanada.com/booking/yyz-sfo' },
        { target: 'book:porter:yyz-sfo-2027-03-14', status: 'found', note: 'PD 2101, C$389, 1 stop' },
      ],
    },
    async run(ctx, input) {
      const items = input.items.map((it) => ({ ...it, target: assertTarget(it.target), topic: it.topic ?? input.topic }));
      const resolved = await resolveTargets(ctx, items.map((it) => ({ target: it.target, url: it.url, note: it.note, contact: it.contact })));
      const out = await logMany(
        ctx,
        items.map((it, i) => ({ ...it, target: resolved[i]!.target, url: resolved[i]!.url, url_key: resolved[i]!.url_key })),
      );
      const lines: string[] = [];
      let logged = 0;
      out.forEach((o, i) => {
        const res = resolved[i]!;
        const renamed = res.target !== items[i]!.target ? ` (was ${items[i]!.target})` : '';
        if (!o.ok) {
          lines.push(`REFUSED ${o.target}${renamed}: ${o.error.message}`);
          return;
        }
        logged++;
        const r = o.result;
        const dup = r.already_found;
        lines.push(
          r.already_done
            ? `${alreadyDoneText(r.already_done, ctx.now)} (${r.target}${renamed})`
            : dup
            ? `ALREADY ${dup.stage.toUpperCase().replace('_', ' ')} by ${dup.by} ${dup.ago}: ${r.target}${renamed}${r.state !== r.status ? ` (stays ${r.state})` : ''}`
            : `${r.status.toUpperCase().replace('_', ' ')} ${r.target}${renamed}${r.expires_at ? ` until ${r.expires_at}` : ''}${r.receipt ? ` receipt: ${r.receipt}` : ''}`,
        );
      });
      lines.unshift(`Logged ${logged}/${out.length}.`);
      const data = {
        logged,
        total: out.length,
        items: out.map((o, i) => {
          const base = o.ok ? { ok: true, ...o.result } : o;
          const res = resolved[i]!;
          return res.entity_alias || res.matched_url || res.matched_contact ? { ...base, requested: res.requested } : base;
        }),
      };
      return { data, text: lines.join('\n') };
    },
  }),

  define({
    name: 'recent',
    audit: { ...ITEM, records: 'none' },
    title: 'Recent actions',
    description:
      'List the latest events across all agents, newest first: stages, claims, outcomes and refused duplicates. Use it to answer ' +
      '"what has been done lately?" or to audit one agent, topic or family of items. Filter by agent, status, topic, or target_prefix ' +
      '(e.g. "book:" for all bookings, "email:acme-corp:" for everything sent to Acme).',
    input: z.object({
      limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
      agent: z.string().max(40).optional().describe('Only this agent, e.g. "n8n".'),
      status: z.enum(STATUSES).optional(),
      topic: topic.optional(),
      target_prefix: z.string().max(80).optional().describe('e.g. "book:" or "email:acme-corp:"'),
    }),
    readOnly: true,
    idempotent: true,
    example: { limit: 10, target_prefix: 'book:' },
    async run(ctx, input) {
      const r = await recent(ctx, input);
      const text = r.actions.length ? [`${r.actions.length} event(s), newest first:`, ...r.actions.map((a) => actionLine(a, ctx.now))].join('\n') : 'No matching actions.';
      return { data: r as unknown as Record<string, unknown>, text };
    },
  }),
] as const;

export type AnyTool = ToolDef<z.ZodObject>;
export const toolList: AnyTool[] = tools as unknown as AnyTool[];
export const toolByName = new Map<string, AnyTool>(toolList.map((t) => [t.name, t]));
