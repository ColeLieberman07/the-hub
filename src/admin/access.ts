import type { MiddlewareHandler } from 'hono';
import { HubError } from '../core/errors';
import type { Env, HubContext } from '../env';

/** Hub-wide settings, email and cleanup belong to the owner (DASHBOARD_KEY). */
export const requireOwner: MiddlewareHandler<{ Bindings: Env; Variables: { ctx: HubContext } }> = async (c, next) => {
  if (!c.get('ctx').caller.owner) throw new HubError('forbidden', 'Only the hub owner can do this.');
  await next();
};
