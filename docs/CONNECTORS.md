# Connectors

A connector links the hub to an outside system, such as a CRM: look something up before an agent claims an item, write back after it is done. None ships yet; HubSpot is planned first. `test/seams.ts` has a working fake one.

## Interface (`src/core/connectors.ts`)

```ts
export interface Connector {
  name: string;                                   // slug; enabled by team_settings 'connector.<name>'
  label: string;
  matches(target: string): boolean;               // e.g. target.startsWith('email:')
  lookup?(item: ConnectorItem, env: Env): Promise<string | null>;
  writeBack?(item: ConnectorItem, env: Env): Promise<string | null>;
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
- **`lookup`** runs before every `claim` of a matching item. Its text (first 300 characters) is added to the claim's answer as `connector_notes`. It is advice and never blocks the claim.
- **`writeBack`** runs after a newly recorded `done`, from `claim`/`log`/`log_many` or email capture, once the response is on its way. A repeated or refused `done` doesn't call it.
- **Failures never stop work.** Each call has 3 seconds. A throw or timeout is recorded as a `connector` event (`lookup_failed`, `write_failed`) with a fixed code: `auth`, `timeout`, `limit` (put it on the error's `code`) or `error`. Messages and response bodies are never stored or logged.
- **Privacy.** A teammate's item reaches a connector only if the hub owner may see it (the topic is shared).

## What it does not do

- **No retries or queue.** A failed write-back stays failed; it shows in the audit.
- **No exactly-once across crashes.** If the Worker stops between `done` and the write-back, it is lost. Use `target` plus `step` as your idempotency key.
- **A timeout doesn't cancel the request** already sent. Pass your own `AbortSignal` to `fetch`.
- **Request limits.** The hub spends a fixed number of D1 queries per request, however many items `log_many` finishes. Your calls spend Worker subrequests: stay well under the free plan's 50 per request, or queue.
