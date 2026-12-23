import type { HubContext } from '../env';
import { itemColumns, itemJoin, openClaimsStatement, stateOf, type ClaimRow, type ItemRow, type OpenClaimRow, type TargetState } from './actions';
import { andVisible, memoryColumns, meParam, toView, type MemoryRow, type MemoryView } from './memory';
import { agentName } from './team';
import { seen, seenByTopic, seenEvent, viewOf } from './visibility';
import { clip, iso, normalizeTopic, relative } from './util';

const DAY = 86_400_000;
/** Without a topic: items touched in this window. With a topic: every item of the topic. */
const ITEM_WINDOW_DAYS = 30;
const MAX_ITEMS = 250;
const MAX_TOPIC_ITEMS = 600;
const MAX_FACTS = 12;

export interface BriefFact {
  id: string;
  fact: string;
  topic: string;
  kind?: string;
  /** A teammate's fact, from a topic they share. */
  by?: string;
}

/** One known item: just enough to decide whether it may be presented. */
export interface BriefItem {
  target: string;
  state: TargetState;
  topic: string | null;
  agent: string | null;
  at: string;
}

/** Unfinished work in the topic: live holds, plus in_progress items whose hold lapsed (still not done). */
export interface OpenWork {
  target: string;
  state: 'in_progress' | 'claimed';
  agent: string | null;
  expires_at: string | null;
  stale: boolean;
  note: string | null;
}

export interface BriefingResult {
  generated_at: string;
  for_agent: string;
  topic: string | null;
  /** topic given: decisions filed under it (a project's decisions), newest first. */
  decisions: BriefFact[];
  /** topic given: unfinished work items of the topic. */
  open_work: OpenWork[];
  preferences: BriefFact[];
  deadlines: BriefFact[];
  facts: BriefFact[];
  holds: Array<{ target: string; agent: string; state: string; expires_at: string; step?: string }>;
  /** topic given: every item of that topic; otherwise items touched in the last 30 days. */
  items: BriefItem[];
  /** topic given: item counts of the other topics. */
  other_topics: Array<{ topic: string; items: number }>;
}

/** What is read per item without teams. */
type ListedItem = Pick<ItemRow, 'target' | 'state' | 'holder_agent' | 'updated_at' | 'expires_at' | 'topic'>;

const brief = (ctx: HubContext, m: MemoryView, withKind = false): BriefFact => ({
  id: m.id,
  fact: m.fact,
  topic: m.topic,
  ...(withKind && m.kind !== 'fact' ? { kind: m.kind } : {}),
  ...(m.user && m.user !== ctx.caller.user ? { by: m.user } : {}),
});

/** An item someone recorded, with whose record (p_*) made it visible. */
type TeamItemRow = ItemRow & { p_user: string; p_state: ClaimRow['state']; p_agent: string | null; p_topic: string | null; p_updated_at: number };

/**
 * With teams: the items the caller or a sharing teammate recorded, as the
 * caller sees them. Each item once, the caller's own record first.
 */
function teamItemsQuery(ctx: HubContext, topic: string | null): D1PreparedStatement {
  return ctx.env.DB.prepare(
    `SELECT ${itemColumns(ctx, '?1', false)}, p.user_id AS p_user, p.state AS p_state, p.agent AS p_agent, p.topic AS p_topic, p.updated_at AS p_updated_at
       FROM person_items p JOIN claims c ON c.target = p.target ${itemJoin(ctx, '?1')}
      WHERE ${topic ? 'p.topic = ?2' : 'p.updated_at >= ?2'} AND ${seenByTopic('p', '?1')}
      ORDER BY p.updated_at DESC LIMIT ?3`,
  ).bind(ctx.caller.user, topic ?? ctx.now - ITEM_WINDOW_DAYS * DAY, topic ? MAX_TOPIC_ITEMS : MAX_ITEMS);
}

function teamItems(ctx: HubContext, rows: TeamItemRow[]): ListedItem[] {
  const byTarget = new Map<string, ListedItem>();
  for (const own of [true, false]) {
    for (const r of rows) {
      if ((r.p_user === ctx.caller.user) !== own || byTarget.has(r.target)) continue;
      const view = viewOf(ctx, r);
      const row = view?.row ?? { ...r, state: r.p_state, holder_agent: r.p_agent, expires_at: r.p_updated_at, updated_at: r.p_updated_at };
      byTarget.set(r.target, { ...row, topic: r.p_topic });
    }
  }
  return [...byTarget.values()];
}

/**
 * Everything an agent needs to choose, in one call: preferences, deadlines,
 * facts of the topic, live holds and the known items of the topic.
 */
export async function briefing(ctx: HubContext, rawTopic?: string): Promise<BriefingResult> {
  const { env, now } = ctx;
  const db = env.DB;
  const topic = rawTopic ? normalizeTopic(rawTopic) || null : null;

  const me = meParam(ctx);
  const M = memoryColumns(ctx);
  const own = (n: number) => (ctx.team ? `AND m.user_id = ?${n}` : '');
  const itemsQuery = ctx.team
    ? teamItemsQuery(ctx, topic)
    : topic
    ? db
        .prepare(`SELECT target, state, holder_agent, updated_at, expires_at, topic FROM claims WHERE topic = ?1 ORDER BY updated_at DESC LIMIT ?2`)
        .bind(topic, MAX_TOPIC_ITEMS)
    : db
        .prepare(`SELECT target, state, holder_agent, updated_at, expires_at, topic FROM claims WHERE updated_at >= ?1 ORDER BY updated_at DESC LIMIT ?2`)
        .bind(now - ITEM_WINDOW_DAYS * DAY, MAX_ITEMS);

  // One D1 round trip. No semantic search here: it needs an embedding call (~175 ms); recall does it on demand.
  const batch = await db.batch([
      // Preferences are personal: a teammate's never apply to this user, even in a shared topic.
      db.prepare(`SELECT ${M} FROM memories m WHERE active = 1 AND kind = 'preference' ${own(1)} ORDER BY created_at DESC LIMIT 25`).bind(...me),
      db.prepare(`SELECT ${M} FROM memories m WHERE active = 1 AND kind = 'deadline' ${andVisible(ctx, 1)} ORDER BY created_at DESC LIMIT 10`).bind(...me),
      topic
        ? db
            .prepare(
              `SELECT ${M} FROM memories m WHERE active = 1 AND topic = ?1 AND kind NOT IN ('deadline','decision')
                  AND (kind <> 'preference' ${ctx.team ? 'OR m.user_id <> ?3' : ''}) ${andVisible(ctx, 3)} ORDER BY created_at DESC LIMIT ?2`,
            )
            .bind(topic, MAX_FACTS, ...me)
        : db.prepare(`SELECT ${M} FROM memories m WHERE active = 1 AND kind NOT IN ('preference','deadline') ${andVisible(ctx, 2)} ORDER BY created_at DESC LIMIT ?1`).bind(MAX_FACTS, ...me),
      openClaimsStatement(ctx),
      itemsQuery,
      !topic
        ? db.prepare(`SELECT 1 WHERE 0`)
        : ctx.team
          ? db
              .prepare(
                `SELECT COALESCE(p.topic, '(none)') AS topic, COUNT(DISTINCT p.target) AS items FROM person_items p JOIN claims c ON c.target = p.target
                  WHERE p.topic IS NOT ?1 AND ${seenByTopic('p', '?2')} GROUP BY p.topic ORDER BY items DESC`,
              )
              .bind(topic, ...me)
          : db.prepare(`SELECT COALESCE(topic, '(none)') AS topic, COUNT(*) AS items FROM claims WHERE topic IS NOT ?1 GROUP BY topic ORDER BY items DESC`).bind(topic),
      topic
        ? db.prepare(`SELECT ${M} FROM memories m WHERE active = 1 AND topic = ?1 AND kind = 'decision' ${andVisible(ctx, 2)} ORDER BY created_at DESC LIMIT 20`).bind(topic, ...me)
        : db.prepare(`SELECT 1 WHERE 0`),
      topic
        ? db
            .prepare(
              `SELECT c.target, c.state, c.holder_agent, c.expires_at,
                      (SELECT a.note FROM actions a WHERE a.target = c.target AND a.status NOT IN ('claimed','refused') AND a.note IS NOT NULL
                          ${ctx.team ? `AND ${seenEvent('a', '?3')}` : ''} ORDER BY a.id DESC LIMIT 1) AS note
                 FROM claims c
                WHERE ${ctx.team ? `EXISTS (SELECT 1 FROM person_items p WHERE p.target = c.target AND p.topic = ?1 AND ${seenByTopic('p', '?3')}) AND ${seen('c', '?3')}` : 'c.topic = ?1'}
                  AND (c.state = 'in_progress' OR (c.state = 'claimed' AND c.expires_at > ?2))
                ORDER BY c.updated_at DESC LIMIT 50`,
            )
            .bind(topic, now, ...me)
        : db.prepare(`SELECT 1 WHERE 0`),
  ]);
  const [prefs, deadlines, factRows, holds, itemRows, others, decisions, open] = batch.map((r) => r.results) as [
    MemoryRow[],
    MemoryRow[],
    MemoryRow[],
    OpenClaimRow[],
    ListedItem[],
    Array<{ topic: string; items: number }>,
    MemoryRow[],
    Array<{ target: string; state: 'in_progress' | 'claimed'; holder_agent: string | null; expires_at: number | null; note: string | null }>,
  ];
  const openWork: OpenWork[] = topic
    ? open.map((r) => ({
        target: r.target,
        state: r.state,
        agent: agentName(ctx, r.holder_agent),
        expires_at: iso(r.expires_at),
        stale: (r.expires_at ?? 0) <= now,
        note: r.note,
      }))
    : [];
  const openTargets = new Set(openWork.map((w) => w.target));

  const items = ctx.team ? teamItems(ctx, itemRows as TeamItemRow[]) : itemRows;
  const view = (r: MemoryRow) => toView(ctx, r);

  return {
    generated_at: iso(now)!,
    for_agent: agentName(ctx, ctx.caller.agent),
    topic,
    decisions: topic ? decisions.map((r) => brief(ctx, view(r))) : [],
    open_work: openWork,
    preferences: prefs.map((r) => brief(ctx, view(r))),
    deadlines: deadlines.map((r) => brief(ctx, view(r))),
    facts: factRows.map((r) => brief(ctx, view(r), true)),
    // Holds in the focused topic already appear under open work.
    holds: holds
      .filter((c) => c.step || !openTargets.has(c.target))
      .map((c) => ({ target: c.target, agent: agentName(ctx, c.holder_agent) ?? '?', state: c.state, expires_at: iso(c.expires_at)!, ...(c.step ? { step: c.step } : {}) })),
    items: items.filter((r) => !openTargets.has(r.target)).map((r) => ({
      target: r.target,
      state: stateOf(r, now),
      topic: r.topic,
      agent: agentName(ctx, r.holder_agent),
      at: iso(r.updated_at)!,
    })),
    other_topics: topic ? others : [],
  };
}

// ── text rendering: one line per entry, no prose ───────────────────────────

/** Items the agent must not present as new come first. */
const STATE_ORDER: TargetState[] = ['in_progress', 'claimed', 'done', 'dismissed', 'found', 'shortlisted', 'failed', 'expired', 'released', 'reopened', 'free'];

const by = (m: BriefFact) => (m.by ? ` (${m.by})` : '');

export function renderBriefing(b: BriefingResult, now: number): string {
  const lines: string[] = [`HUB ${b.for_agent} ${b.generated_at.slice(0, 16).replace('T', ' ')}Z${b.topic ? ` topic=${b.topic}` : ''}`];

  // A project's decisions and open work come first.
  if (b.decisions.length) lines.push(`DECISIONS ${b.topic}:`, ...b.decisions.map((m) => `- ${m.fact}${by(m)} [${m.id}]`));
  if (b.open_work.length) {
    lines.push(
      `OPEN WORK ${b.topic}:`,
      ...b.open_work.map(
        (w) =>
          `- ${w.state} ${w.target} ${w.agent ?? '?'} ${w.stale ? 'hold lapsed' : `until ${relative(Date.parse(w.expires_at!), now)}`}${w.note ? ` "${clip(w.note, 120)}"` : ''}`,
      ),
    );
  }
  lines.push('PREFS (apply all, silently):');
  lines.push(...(b.preferences.length ? b.preferences.map((m) => `- ${m.fact} [${m.id}]`) : ['- none']));
  if (b.deadlines.length) lines.push('DEADLINES:', ...b.deadlines.map((m) => `- ${m.fact}${by(m)} [${m.id}]`));
  if (b.facts.length) lines.push('FACTS:', ...b.facts.map((m) => `- ${m.fact}${m.kind ? ` {${m.kind}}` : ''}${by(m)} [${m.id}]`));
  if (b.holds.length) {
    lines.push('HOLDS (hands off unless yours):', ...b.holds.map((c) => `- ${c.target}${c.step ? `#${c.step}` : ''} ${c.agent} ${c.state} until ${relative(Date.parse(c.expires_at), now)}`));
  }

  lines.push(`KNOWN ${b.topic ?? `last ${ITEM_WINDOW_DAYS}d`} (${b.items.length}): done/dismissed/found = never new · shortlisted = may return · in_progress/claimed = hands off`);
  const sorted = [...b.items].sort((x, y) => STATE_ORDER.indexOf(x.state) - STATE_ORDER.indexOf(y.state) || x.target.localeCompare(y.target));
  lines.push(...(sorted.length ? sorted.map((t) => `${t.state} ${t.target}${!b.topic && t.topic ? ` #${t.topic}` : ''}`) : ['- none']));
  if (b.other_topics.length) lines.push(`OTHER TOPICS: ${b.other_topics.map((o) => `${o.topic} ${o.items}`).join(', ')}`);
  return lines.join('\n');
}
