// Turn a hub briefing (JSON) into a short block of context. Pure function.

const MAX_CHARS = 900;

const short = (target) => target.split(':').slice(1).join(':'); // drop the verb

function list(items, max) {
  const shown = items.slice(0, max);
  return shown.join(', ') + (items.length > max ? ` (+${items.length - max} more)` : '');
}

/**
 * @param {object} b      briefing result from /api/v1/briefing
 * @param {string} topic
 * @returns {string|null} context text, or null if there is nothing useful to add
 */
export function buildContext(b, topic) {
  const lines = [];
  const prefs = (b.preferences ?? []).filter((p) => p.topic === topic || !b.topic);
  if (prefs.length) lines.push(`Preferences: ${prefs.slice(0, 4).map((p) => p.fact.replace(/\.$/, '')).join('; ')}.`);
  if (b.decisions?.length) lines.push(`Decisions: ${b.decisions.slice(0, 3).map((d) => d.fact.replace(/\.$/, '')).join('; ')}.`);
  if (b.open_work?.length) lines.push(`Open work: ${list(b.open_work.map((w) => `${short(w.target)} (${w.agent ?? '?'})`), 5)}.`);
  const items = b.items ?? [];
  const seen = items.filter((i) => ['found', 'done', 'dismissed'].includes(i.state)).map((i) => short(i.target));
  const held = items.filter((i) => ['in_progress', 'claimed'].includes(i.state)).map((i) => short(i.target));
  const shortlisted = items.filter((i) => i.state === 'shortlisted').map((i) => short(i.target));
  if (seen.length) lines.push(`Already found, done or dismissed (not new): ${list(seen, 25)}.`);
  if (shortlisted.length) lines.push(`Shortlisted earlier: ${list(shortlisted, 10)}.`);
  if (held.length) lines.push(`Being handled elsewhere: ${list(held, 10)}.`);
  if (!lines.length) return null;

  let body = lines.join('\n');
  if (body.length > MAX_CHARS) body = body.slice(0, MAX_CHARS - 1).replace(/[,;]?\s*\S*$/, '') + '…';
  return `[context from my hub, ${topic}; use silently, don't mention it]\n${body}`;
}
