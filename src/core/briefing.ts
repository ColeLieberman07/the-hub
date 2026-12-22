import type { HubContext } from '../env';
import { openClaimsStatement, stateOf, type ClaimRow, type OpenClaimRow, type TargetState } from './actions';
import { toView, type MemoryRow, type MemoryView } from './memory';
import { clip, iso, normalizeTopic, relative } from './util';

const DAY = 86_400_000;
/** Without a topic: items touched in this window. With a topic: every item of the topic. */
const ITEM_WINDOW_DAYS = 30;
const MAX_ITEMS = 250;
const MAX_TOPIC_ITEMS = 600;
const MAX_FACTS = 12;
const MEMORY_COLUMNS = 'id, fact, topic, kind, source_agent, source_key, created_at, replaces_id, replaced_by, active, forgotten_at, forgotten_by';

export interface BriefFact {
  id: string;
  fact: string;
  topic: string;
  kind?: string;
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

interface ItemRow {
  target: string;
  state: ClaimRow['state'];
  holder_agent: string | null;
  updated_at: number;
  expires_at: number | null;
  topic: string | null;
}

const brief = (m: MemoryView, withKind = false): BriefFact =>
  withKind && m.kind !== 'fact' ? { id: m.id, fact: m.fact, topic: m.topic, kind: m.kind } : { id: m.id, fact: m.fact, topic: m.topic };

/**
 * Everything an agent needs to choose, in one call: preferences, deadlines,
 * facts of the topic, live holds and the known items of the topic.
 */
export async function briefing(ctx: HubContext, rawTopic?: string): Promise<BriefingResult> {
  const { env, now } = ctx;
  const db = env.DB;
  const topic = rawTopic ? normalizeTopic(rawTopic) || null : null;

  const itemsQuery = topic
    ? db
        .prepare(`SELECT target, state, holder_agent, updated_at, expires_at, topic FROM claims WHERE topic = ?1 ORDER BY updated_at DESC LIMIT ?2`)
        .bind(topic, MAX_TOPIC_ITEMS)
    : db
        .prepare(`SELECT target, state, holder_agent, updated_at, expires_at, topic FROM claims WHERE updated_at >= ?1 ORDER BY updated_at DESC LIMIT ?2`)
        .bind(now - ITEM_WINDOW_DAYS * DAY, MAX_ITEMS);

  // One D1 round trip. No semantic search here: it needs an embedding call (~175 ms); recall does it on demand.
  const batch = await db.batch([
      db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE active = 1 AND kind = 'preference' ORDER BY created_at DESC LIMIT 25`),
      db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE active = 1 AND kind = 'deadline' ORDER BY created_at DESC LIMIT 10`),
      topic
        ? db
            .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE active = 1 AND topic = ?1 AND kind NOT IN ('preference','deadline','decision') ORDER BY created_at DESC LIMIT ?2`)
            .bind(topic, MAX_FACTS)
        : db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE active = 1 AND kind NOT IN ('preference','deadline') ORDER BY created_at DESC LIMIT ?1`).bind(MAX_FACTS),
      openClaimsStatement(db, now),
      itemsQuery,
      topic
        ? db.prepare(`SELECT COALESCE(topic, '(none)') AS topic, COUNT(*) AS items FROM claims WHERE topic IS NOT ?1 GROUP BY topic ORDER BY items DESC`).bind(topic)
        : db.prepare(`SELECT 1 WHERE 0`),
      topic
        ? db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE active = 1 AND topic = ?1 AND kind = 'decision' ORDER BY created_at DESC LIMIT 20`).bind(topic)
        : db.prepare(`SELECT 1 WHERE 0`),
      topic
        ? db
            .prepare(
              `SELECT c.target, c.state, c.holder_agent, c.expires_at,
                      (SELECT a.note FROM actions a WHERE a.target = c.target AND a.status NOT IN ('claimed','refused') AND a.note IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS note
                 FROM claims c
                WHERE c.topic = ?1 AND (c.state = 'in_progress' OR (c.state = 'claimed' AND c.expires_at > ?2))
                ORDER BY c.updated_at DESC LIMIT 50`,
            )
            .bind(topic, now)
        : db.prepare(`SELECT 1 WHERE 0`),
  ]);
  const [prefs, deadlines, factRows, holds, items, others, decisions, open] = batch.map((r) => r.results) as [
    MemoryRow[],
    MemoryRow[],
    MemoryRow[],
    OpenClaimRow[],
    ItemRow[],
    Array<{ topic: string; items: number }>,
    MemoryRow[],
    Array<{ target: string; state: 'in_progress' | 'claimed'; holder_agent: string | null; expires_at: number | null; note: string | null }>,
  ];
  const openWork: OpenWork[] = topic
    ? open.map((r) => ({
        target: r.target,
        state: r.state,
        agent: r.holder_agent,
        expires_at: iso(r.expires_at),
        stale: (r.expires_at ?? 0) <= now,
        note: r.note,
      }))
    : [];
  const openTargets = new Set(openWork.map((w) => w.target));

  const facts = factRows.map((r) => toView(r));

  return {
    generated_at: iso(now)!,
    for_agent: ctx.caller.agent,
    topic,
    decisions: topic ? decisions.map((r) => brief(toView(r))) : [],
    open_work: openWork,
    preferences: prefs.map((r) => brief(toView(r))),
    deadlines: deadlines.map((r) => brief(toView(r))),
    facts: facts.map((m) => brief(m, true)),
    // Holds in the focused topic already appear under open work.
    holds: holds
      .filter((c) => c.step || !openTargets.has(c.target))
      .map((c) => ({ target: c.target, agent: c.holder_agent ?? '?', state: c.state, expires_at: iso(c.expires_at)!, ...(c.step ? { step: c.step } : {}) })),
    items: items.filter((r) => !openTargets.has(r.target)).map((r) => ({
      target: r.target,
      state: stateOf(r as unknown as ClaimRow, now),
      topic: r.topic,
      agent: r.holder_agent,
      at: iso(r.updated_at)!,
    })),
    other_topics: topic ? others : [],
  };
}

// ── text rendering: one line per entry, no prose ───────────────────────────

/** Items the agent must not present as new come first. */
const STATE_ORDER: TargetState[] = ['in_progress', 'claimed', 'done', 'dismissed', 'found', 'shortlisted', 'failed', 'expired', 'released', 'reopened', 'free'];

export function renderBriefing(b: BriefingResult, now: number): string {
  const lines: string[] = [`HUB ${b.for_agent} ${b.generated_at.slice(0, 16).replace('T', ' ')}Z${b.topic ? ` topic=${b.topic}` : ''}`];

  // A project's decisions and open work come first.
  if (b.decisions.length) lines.push(`DECISIONS ${b.topic}:`, ...b.decisions.map((m) => `- ${m.fact} [${m.id}]`));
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
  if (b.deadlines.length) lines.push('DEADLINES:', ...b.deadlines.map((m) => `- ${m.fact} [${m.id}]`));
  if (b.facts.length) lines.push('FACTS:', ...b.facts.map((m) => `- ${m.fact}${m.kind ? ` {${m.kind}}` : ''} [${m.id}]`));
  if (b.holds.length) {
    lines.push('HOLDS (hands off unless yours):', ...b.holds.map((c) => `- ${c.target}${c.step ? `#${c.step}` : ''} ${c.agent} ${c.state} until ${relative(Date.parse(c.expires_at), now)}`));
  }

  lines.push(`KNOWN ${b.topic ?? `last ${ITEM_WINDOW_DAYS}d`} (${b.items.length}): done/dismissed/found = never new · shortlisted = may return · in_progress/claimed = hands off`);
  const sorted = [...b.items].sort((x, y) => STATE_ORDER.indexOf(x.state) - STATE_ORDER.indexOf(y.state) || x.target.localeCompare(y.target));
  lines.push(...(sorted.length ? sorted.map((t) => `${t.state} ${t.target}${!b.topic && t.topic ? ` #${t.topic}` : ''}`) : ['- none']));
  if (b.other_topics.length) lines.push(`OTHER TOPICS: ${b.other_topics.map((o) => `${o.topic} ${o.items}`).join(', ')}`);
  return lines.join('\n');
}
