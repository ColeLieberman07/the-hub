import type { HubContext } from '../env';

/**
 * People and agent names. The owner's agents keep their plain name ('claude'); a
 * teammate's agent is recorded as '<person>/<agent>' ('sam/claude'), so equal names
 * never collide. Who may see what is in visibility.ts.
 */

export const OWNER = 'owner';

/** An agent as the caller knows it: their own without prefix, everyone else's with one. */
export function agentName(ctx: HubContext, stored: string): string;
export function agentName(ctx: HubContext, stored: string | null): string | null;
export function agentName(ctx: HubContext, stored: string | null): string | null {
  const me = ctx.caller.user;
  if (stored === null || me === OWNER) return stored;
  if (stored.startsWith(`${me}/`)) return stored.slice(me.length + 1);
  return stored.includes('/') ? stored : `${OWNER}/${stored}`;
}

/** The reverse of agentName, for filters. */
export function storedAgent(ctx: HubContext, name: string): string {
  const me = ctx.caller.user;
  if (name.startsWith(`${OWNER}/`)) return name.slice(OWNER.length + 1);
  return me === OWNER || name.includes('/') ? name : `${me}/${name}`;
}
