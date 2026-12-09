/** Each agent gets one colour, used for every dot, chip and border that refers to it. */
const KNOWN: Record<string, { label: string; color: string }> = {
  claude: { label: 'Claude', color: '#D97757' },
  chatgpt: { label: 'ChatGPT', color: '#10A37F' },
  n8n: { label: 'n8n', color: '#EA4B71' },
  zapier: { label: 'Zapier', color: '#F5A524' },
  muse: { label: 'Muse', color: '#3B82F6' },
  extension: { label: 'Extension', color: '#A855F7' },
  email: { label: 'Email', color: '#06B6D4' },
  dashboard: { label: 'Dashboard', color: '#8E8E99' },
};

const FALLBACK = ['#3B82F6', '#06B6D4', '#84CC16', '#EAB308', '#A855F7', '#14B8A6'];

function hash(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** Colours chosen in the agent manager (server-side), refreshed on every pulse. */
const custom = new Map<string, string>();
export function setAgentColors(list: Array<{ agent: string; color?: string | null }>): void {
  for (const a of list) if (a.color) custom.set(a.agent, a.color);
}

export function agentColor(agent: string | null | undefined): string {
  if (!agent) return '#8E8E99';
  return custom.get(agent) ?? KNOWN[agent]?.color ?? FALLBACK[hash(agent) % FALLBACK.length]!;
}

export function agentLabel(agent: string | null | undefined): string {
  if (!agent) return 'Unknown';
  return KNOWN[agent]?.label ?? agent.charAt(0).toUpperCase() + agent.slice(1);
}

/** Stable display order: known platforms first. */
export function sortAgents<T extends { agent: string }>(list: T[]): T[] {
  const order = Object.keys(KNOWN);
  return [...list].sort((a, b) => {
    const ia = order.indexOf(a.agent);
    const ib = order.indexOf(b.agent);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.agent.localeCompare(b.agent);
  });
}
