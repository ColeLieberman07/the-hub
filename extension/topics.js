// Pick the most likely hub topic for a message. Pure function, no I/O, so it
// can be tested outside the browser.

/** Words that point at the common topics, in addition to the topic's own name. */
export const KEYWORDS = {
  'job-search': ['job', 'jobs', 'intern', 'internship', 'internships', 'co-op', 'coop', 'apply', 'application', 'applications', 'resume', 'cv', 'cover letter', 'recruiter', 'interview', 'posting', 'postings', 'hiring', 'role', 'roles', 'new grad'],
  travel: ['flight', 'flights', 'fly', 'hotel', 'hotels', 'trip', 'travel', 'airbnb', 'itinerary', 'visa', 'airport', 'layover', 'booking'],
  purchases: ['buy', 'buying', 'purchase', 'price', 'prices', 'deal', 'deals', 'cheapest', 'order', 'headphones', 'laptop', 'phone', 'product', 'review', 'reviews', 'worth it'],
  research: ['paper', 'papers', 'research', 'study', 'studies', 'arxiv', 'literature', 'survey'],
  sales: ['lead', 'leads', 'prospect', 'prospects', 'outreach', 'cold email', 'pipeline'],
  content: ['post', 'linkedin', 'tweet', 'thread', 'blog', 'publish', 'newsletter'],
  reading: ['book', 'books', 'read', 'reading', 'novel'],
};

const norm = (s) => ` ${s.toLowerCase().replace(/[^a-z0-9+#]+/g, ' ').trim()} `;

/**
 * @param {string} message   the user's message
 * @param {string[]} topics  topics known to the hub (from a general briefing)
 * @returns {string|null}    the best topic, or null when nothing fits
 */
export function pickTopic(message, topics) {
  const text = norm(message);
  let best = null;
  let bestScore = 0;
  const candidates = new Set([...topics, ...Object.keys(KEYWORDS).filter((t) => topics.includes(t))]);
  for (const topic of candidates) {
    let score = 0;
    // The topic's own name ("the-hub" matches "the hub"; a project name is a strong signal).
    const name = norm(topic.replace(/-/g, ' '));
    if (name.trim().length > 2 && text.includes(name)) score += 3;
    for (const w of KEYWORDS[topic] ?? []) if (text.includes(norm(w))) score += 1;
    if (score > bestScore) {
      best = topic;
      bestScore = score;
    }
  }
  return best;
}
