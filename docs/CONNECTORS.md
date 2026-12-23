# Connectors

A connector links the hub to an outside system, such as a CRM: look something up when an agent claims an item, write back after it is done. Salesforce ships ([SALESFORCE.md](SALESFORCE.md)). `test/seams.ts` has a minimal fake one.

## Another CRM

Write a `CrmAdapter` (`src/crm/types.ts`: `configured`, `check`, `find`, `write`, `findWritten`) like `src/crm/salesforce.ts`, add `crmConnector(it)` to the list in `src/crm/index.ts`, and add its secrets to `src/env.ts`. Recency, approval, the queue, retries, the circuit breaker, audit, the admin API and the dashboard panel come with it. Nothing under `src/core/` changes.

## Interface (`src/core/connectors.ts`)

```ts
export interface Connector {
  name: string;                                   // slug; enabled by team_settings 'connector.<name>'
  label: string;
  matches(target: string): boolean;               // e.g. target.startsWith('email:')
  available?(ctx): boolean;                       // false: not listed, not called
  lookup?(item, ctx): Promise<string | Advice | null>;
  privateNote?: string;                           // said when privacy forbids the lookup
  failureNote?: string;                           // said when it throws or times out
  writeBack?(item, ctx): Promise<string | null>;
  queueWrites?(items, ctx): Promise<void>;        // instead of writeBack: all of a request's dones at once
}
```

`ConnectorItem`: `target`, `step?`, `topic`, `note`, `receipt`, `contact`, `person`, `agent`.

## Add one

1. Write it in its own file.
2. `connectors.push(myConnector)` where the Worker loads.
3. Put its credentials in Worker secrets (`wrangler secret put`), read from `env`. Never in `team_settings`.
4. The hub owner turns it on in the dashboard (Overview → weekly summary → Options), or `PUT /api/admin/settings {"connectors": {"<name>": true}}`.

## What the hub guarantees

- **Off by default.** No setting, no calls. Needs migration 0010.
- **`lookup`** runs after a `claim` of a matching item wins. Its text is added to the claim's answer as `connector_notes` (an `Advice` may add `external_activity`). It is advice and never changes the claim.
- **`writeBack`** runs after a newly recorded `done`, from `claim`/`log`/`log_many` or email capture, once the response is on its way. A repeated or refused `done` doesn't call it.
- **Failures never stop work.** Each call has 3 seconds. A throw or timeout is recorded as a `connector` event (`lookup_failed`, `write_failed`) with a fixed code: `auth`, `timeout`, `limit` (put it on the error's `code`) or `error`. Messages and response bodies are never stored or logged.
- **Privacy.** A teammate's item reaches a connector only if the hub owner may see it (the topic is shared).

## What it does not do

- **No retries for `writeBack`.** A failed one stays failed; it shows in the audit. Use `queueWrites` for your own queue, as the CRM connectors do.
- **No exactly-once across crashes.** If the Worker stops between `done` and the write-back, it is lost. Use `target` plus `step` as your idempotency key.
- **A timeout doesn't cancel the request** already sent. Pass your own `AbortSignal` to `fetch`.
- **Request limits.** The hub spends a fixed number of D1 queries per request, however many items `log_many` finishes. Your calls spend Worker subrequests: stay well under the free plan's 50 per request, or queue.
