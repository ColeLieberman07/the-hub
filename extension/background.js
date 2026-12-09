// Service worker: talks to the hub, owns the settings and the toolbar badge.
// The key never leaves chrome.storage.local and this worker; pages never see it.
import { buildContext } from './context.js';
import { pickTopic } from './topics.js';

const TIMEOUT_MS = 2500;
const TOPICS_TTL_MS = 10 * 60_000;
let topicsCache = { at: 0, hub: '', topics: [] };

async function settings() {
  const s = await chrome.storage.local.get(['hubUrl', 'key', 'enabled']);
  return { hubUrl: (s.hubUrl ?? '').replace(/\/+$/, ''), key: s.key ?? '', enabled: s.enabled !== false };
}

async function hubGet(s, path) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${s.hubUrl}/api/v1/${path}`, { headers: { 'x-hub-key': s.key }, signal: ctl.signal });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok) throw Object.assign(new Error(body?.error?.message ?? `HTTP ${res.status}`), { status: res.status });
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

async function knownTopics(s) {
  if (topicsCache.hub === s.hubUrl && Date.now() - topicsCache.at < TOPICS_TTL_MS) return topicsCache.topics;
  const b = await hubGet(s, 'briefing');
  const topics = new Set();
  for (const x of [...(b.items ?? []), ...(b.preferences ?? []), ...(b.deadlines ?? []), ...(b.facts ?? [])]) if (x.topic) topics.add(x.topic);
  topicsCache = { at: Date.now(), hub: s.hubUrl, topics: [...topics] };
  return topicsCache.topics;
}

/** Context for one outgoing message, or null (no topic, nothing useful, hub off or down). */
async function contextFor(text) {
  const s = await settings();
  if (!s.enabled || !s.hubUrl || !s.key) return null;
  try {
    const topic = pickTopic(text, await knownTopics(s));
    if (!topic) return null;
    const b = await hubGet(s, `briefing?topic=${encodeURIComponent(topic)}`);
    await setStatus('ok');
    return buildContext(b, topic);
  } catch (e) {
    await setStatus(e.status === 401 ? 'bad_key' : 'down');
    return null;
  }
}

// ── status + badge ──────────────────────────────────────────────────────────

async function setStatus(status) {
  await chrome.storage.local.set({ status, statusAt: Date.now() });
  await paint();
}

async function paint() {
  const s = await settings();
  const { status } = await chrome.storage.local.get('status');
  const connected = s.enabled && s.hubUrl && s.key && status === 'ok';
  await chrome.action.setBadgeBackgroundColor({ color: connected ? '#16A34A' : '#8E8E99' });
  await chrome.action.setBadgeText({ text: connected ? 'on' : s.enabled ? (s.key ? '!' : '') : 'off' });
  const why = !s.enabled ? 'off' : !s.hubUrl || !s.key ? 'not set up: open Options' : status === 'bad_key' ? 'key rejected' : status === 'down' ? 'hub unreachable; messages are sent unchanged' : 'connected';
  await chrome.action.setTitle({ title: `the hub: ${why}` });
}

async function ping() {
  const s = await settings();
  if (!s.enabled || !s.hubUrl || !s.key) return paint();
  try {
    await hubGet(s, 'recent?limit=1');
    await setStatus('ok');
  } catch (e) {
    await setStatus(e.status === 401 ? 'bad_key' : 'down');
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('ping', { periodInMinutes: 5 });
  ping();
});
chrome.runtime.onStartup.addListener(ping);
chrome.alarms.onAlarm.addListener((a) => a.name === 'ping' && ping());
chrome.storage.onChanged.addListener((changes) => {
  if (changes.hubUrl || changes.key || changes.enabled) {
    topicsCache = { at: 0, hub: '', topics: [] };
    ping();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'hub-context') {
    contextFor(String(msg.text ?? '')).then((context) => reply({ context }), () => reply({ context: null }));
    return true; // async reply
  }
  if (msg?.type === 'hub-ping') {
    ping().then(() => chrome.storage.local.get('status')).then((s) => reply(s));
    return true;
  }
  return false;
});
