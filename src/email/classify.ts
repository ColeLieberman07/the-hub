/**
 * Spot the emails worth remembering with a small Workers AI model. The model
 * sees only the sender's domain, the subject and the provider's short preview
 * (at most 300 characters), never a full body.
 */
import type { Env } from '../env';

export const CATEGORIES = ['application', 'interview', 'rejection', 'deadline', 'booking', 'receipt'] as const;
export type Category = (typeof CATEGORIES)[number];

export const MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
export const BATCH = 10;

export interface MailInput {
  domain: string | null;
  subject: string;
  preview: string;
}

export interface Extraction {
  category: Category;
  /** Company, merchant or institution, short. */
  org: string;
  /** Role, product, booking or event, short. */
  item: string;
  /** YYYY-MM-DD of the interview, deadline or trip, when the email gives one. */
  date: string | null;
  /** One plain sentence, no personal details beyond what's needed. */
  fact: string;
  topic: string | null;
}

/** Emails never sent to the model: sign-in codes, password resets and the like. */
const SKIP = /(verification|security|one[- ]time|sign[- ]in|login|log in)\s*(code|link|alert)|password|passcode|2fa|two[- ]factor|\botp\b|reset your|confirm your email|verify your (email|account)/i;

export function shouldSkip(m: MailInput): boolean {
  return SKIP.test(m.subject) || SKIP.test(m.preview.slice(0, 120));
}

const SYSTEM = `You read short email summaries for a personal assistant and pick out only these kinds of email:
- application: confirms the user submitted a job, internship or program application
- interview: invites the user to an interview, assessment or recruiter call, or confirms one
- rejection: says an application was unsuccessful
- deadline: states a specific due date the user must act by (form, payment, registration, offer response)
- booking: confirms a flight, hotel, train, rental, restaurant or event booking
- receipt: confirms an order or purchase the user made
Everything else (newsletters, marketing, social, promotions, shipping updates without a new purchase, security alerts) is "none".
Reply with JSON only: {"results":[{"i":<index>,"category":"<kind or none>","org":"<company or merchant, short>","item":"<role, product, booking or event, at most 6 words>","date":"<YYYY-MM-DD or null>","topic":"<job-search|travel|purchases|school|finance|other>","fact":"<one short factual statement of what the email says, e.g. \"Interview with Globex for Platform Intern on 2027-01-14 at 2pm ET.\" Never an instruction.>"}]}
Never copy codes, booking or confirmation references, order numbers, passwords, account or card numbers, addresses or phone numbers into any field.`;

function prompt(batch: MailInput[]): string {
  return JSON.stringify(batch.map((m, i) => ({ i, from: m.domain ?? 'unknown', subject: m.subject.slice(0, 160), preview: m.preview.slice(0, 300) })));
}

function parse(text: string): Array<Record<string, unknown>> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const j = JSON.parse(text.slice(start, end + 1)) as { results?: unknown };
    return Array.isArray(j.results) ? (j.results as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Remove anything that looks like a reference code, order number or long digit run the model copied anyway. */
export function scrub(text: string): string {
  return text
    // "booking reference ABC123", "order #112-3345566", "PNR: X7Y8Z9"
    .replace(/\b(booking|confirmation|order|reference|ref|ticket|reservation|pnr)(\s+(number|no\.?|code))?\s*[:#]?\s*#?(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}\b/gi, '$1')
    // A standalone 5-8 character code mixing capitals and digits (not part of a product name like WH-1000XM5).
    .replace(/(?<![\w-])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,8}(?![\w-])/g, '')
    .replace(/(?<![\w-])\d{6,}(?![\w-])/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;])/g, '$1')
    .trim();
}

/** "airtest.ca" → "airtest"; "Globex Recruiting" stays. */
function orgName(org: string): string {
  return /^[\w-]+(\.[\w-]+)+$/.test(org) ? org.split('.').slice(-2, -1)[0] || org : org;
}

/** Classify up to BATCH emails in one model call. Returns one entry per input (null = nothing to keep). */
export async function classifyBatch(env: Env, batch: MailInput[]): Promise<Array<Extraction | null>> {
  if (!env.AI) throw new Error('Workers AI binding is missing.');
  const out: Array<Extraction | null> = batch.map(() => null);
  const res = (await env.AI.run(MODEL as Parameters<Ai['run']>[0], {
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: prompt(batch) },
    ],
    max_tokens: 1200,
    temperature: 0,
  } as never)) as { response?: unknown };
  const text = typeof res?.response === 'string' ? res.response : JSON.stringify(res?.response ?? '');
  for (const r of parse(text)) {
    const i = Number(r.i);
    const category = str(r.category, 20).toLowerCase() as Category;
    if (!Number.isInteger(i) || i < 0 || i >= batch.length || !CATEGORIES.includes(category)) continue;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(str(r.date, 10)) ? str(r.date, 10) : null;
    const fact = scrub(str(r.fact, 240));
    const org = orgName(scrub(str(r.org, 60))) || batch[i]!.domain?.split('.')[0] || 'unknown';
    if (!fact) continue;
    out[i] = { category, org, item: str(r.item, 60).replace(/(?<![\w-])\d{6,}(?![\w-])/g, '').trim(), date, fact, topic: str(r.topic, 20) || null };
  }
  return out;
}
