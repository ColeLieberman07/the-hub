# Architecture: the parts you extend

The README covers how the hub works. This covers the seams added for the audit log and weekly summary, and how to add to each. `test/seams.ts` adds one of everything from outside `src/`; copy from it.

## The event envelope

Audit, export, the dashboard feed and the weekly summary read one table, `events` (migration 0010), through one function, `listEntries` (`src/core/audit.ts`).

| Column | |
|---|---|
| `schema_version` | version of this shape, now 1 |
| `kind` | what it is about: `item`, `memory`, `share`, `team`, `agent`, `settings`, `data`, `connector`, or a tool's own |
| `outcome` | what happened: `done`, `refused`, `stored`, `joined`, ... (the audit's "status" filter) |
| `person`, `agent`, `at` | who and when |
| `subject`, `topic` | what it was done to, and the topic that decides who may see it |
| `payload` | JSON; meaning depends on `kind` |
| `source`, `source_id` | set on rows mirrored from `actions` or `memories` |

`kind` and `outcome` are open sets. A new one needs no migration and no reader change.

Two ways in:

- **Triggers** mirror `actions` and `memories` inside the same write, so the previous Worker version's writes are recorded too. Deleting a row deletes its events. Every NOT NULL value a trigger copies has a fallback (`agent` becomes `unknown`), so a bad row can't block the write.
- **`recordEvent`** (`src/core/events.ts`) for everything else. Call it after the change has committed. It never throws: a failure is logged and the change stands.

Before migration 0010 the feed reads the same shape projected from `actions`, and audit, summary and settings answer `not_configured`.

A change to the meaning of an existing column bumps `SCHEMA_VERSION`. Adding payload fields or kinds doesn't.

## The tool registry

`src/tools/registry.ts` is the one list of tools: MCP, REST, OpenAPI and `/health` are generated from it. Each tool also declares `audit`:

```ts
audit: {
  kind: 'supplier_ping', label: 'Supplier ping', category: 'work',
  records: 'call',                                   // or 'triggers' (writes actions/memories), or 'none' (reads only)
  detail: (p) => `asked ${p.supplier}`,
  receipt: (p) => `ticket ${p.ticket}`,
  event: (input, data) => ({ outcome: 'sent', subject: `supplier:${input.supplier}`, payload: { supplier: input.supplier } }),
}
```

**Add a tool:** add one `define({...})`. It appears in every transport, the audit, the feed, the summary counts and exports.

With `records: 'call'`, `executeTool` records one event after a successful call. Only what `event` returns is stored, never the raw input. Set `topic` there if teammates should be able to see it once shared; without one it stays private.

Kinds that no tool writes are described in `src/core/kinds.ts`. An unknown kind still shows, under its own name.

## Who may see what

`src/core/visibility.ts` is the only copy of the privacy rules. `test/visibility.ts` fails if another file starts deciding from shares.

| Function | For |
|---|---|
| `seen`, `seenByTopic`, `seenEvent`, `seenEnvelope` | SQL conditions: ledger/claims, facts, actions, events |
| `viewOf` | what a caller gets of an item, private form included |
| `redactEvent` | what the owner gets of a teammate's private event: person and time |
| `ownerView` | before anything leaves through something the owner controls |

Rules: private to its person until they share the topic; the current topic of an item must be shared too; sharing is read at query time; the owner has no view into private work, but the audit shows the owner that something happened. `team` events (joins, removals, invites) are visible to the owner.

The audit drops redacted rows when filtering by agent, topic or status, so a filter can't reveal what is hidden.

**Add a reader:** read events through `listEntries`. Anything else puts one of the SQL conditions in its `WHERE`.

## Export formats and summary sections

- **Format:** one entry in `exportFormats` (`src/core/export.ts`): `{ id, contentType, render(entries) }`. The dashboard shows a button for it. CSV cells go through `csvCell`, which defuses spreadsheet formulas; reuse it for anything a spreadsheet opens.
- **Summary section:** one entry in `summarySections` (`src/core/summary.ts`): `{ id, title, build(events) }`. It receives only events the viewer may read in full.

Nothing here sends email.

## Connectors

See [CONNECTORS.md](CONNECTORS.md).

## Migrations

Additive only, each with a file in `rollback/`. The Worker must run before and after: each migration creates a marker trigger last, and `src/core/schema.ts` reads the markers with every request. Roll back newest first (`npm run db:rollback -- 0010`), database before Worker.
