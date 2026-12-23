/** The CRMs this hub can link to. Another one is an adapter file and a line here. */
import { connectors } from '../core/connectors';
import { readSchema } from '../core/schema';
import type { Env } from '../env';
import { crmConnector } from './connector';
import { drain } from './queue';
import { salesforce } from './salesforce';

export const crmConnectors = [crmConnector(salesforce)];

connectors.push(...crmConnectors);

export const crmNamed = (name: string) => crmConnectors.find((c) => c.name === name);

/** Hourly: send the writes that are due, among them retries. */
export async function drainCrmWrites(env: Env): Promise<void> {
  const schema = await readSchema(env.DB);
  if (!schema.crm) return;
  for (const c of crmConnectors) await drain(env, c.adapter, schema.team);
}
