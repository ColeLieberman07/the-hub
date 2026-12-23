# the hub

**Shared memory and a shared to-do log for my AI agents, so Claude, ChatGPT and n8n stop repeating each other's work.**
One Cloudflare Worker exposes 9 tools over MCP and REST; any agent that connects knows what the others know and what they've already done.

![The hub dashboard (demo data)](docs/dashboard.png)

<sub>Dashboard running on made-up demo data (`npm run seed` fills a local database with fictional companies and people).</sub>

---

## The problem I hit

I was using ChatGPT and Claude side by side to find summer internships. Neither one knew what the other had already suggested, so they kept handing me the same postings as if they were new, and I came close to applying to the same internship twice: once from each chat.

The underlying gap is general. MCP standardizes how an agent talks to *tools*, and A2A how agents talk to *each other*, but nothing owns the **shared state between agents on different platforms**: the facts they should all respect, and the record of who is doing or has done what. The same failure shows up anywhere several agents work for one person: two agents booking the same flight, emailing the same lead, buying the same product, or redoing the same piece of a project. So I built the hub as general coordination infrastructure, with job search as the first use case.

## How it works

The hub has two layers:

| Layer | Answers | Key property |
|---|---|---|
| **Memory** | "What do we know?" Preferences, decisions, deadlines, contacts, project status. | Versioned: replacing a fact keeps the old one as history. Warns about near-duplicates. Rejects secrets. |
| **Activity log** | "What has been found or done, and who is working on what right now?" | `claim` is atomic, so two agents can't both win. Refused claims are recorded. Full history per item. |

Every agent follows the same two-call loop:

```mermaid
sequenceDiagram
    autonumber
    participant U as Me
    participant A as Agent (Claude, ChatGPT, n8n)
    participant H as the hub
    U->>A: "Find me backend internships in Toronto"
    A->>H: briefing(topic: "job-search")
    H-->>A: preferences + every known item, one line each<br/>(found / done / dismissed / held by another agent)
    Note over A: Drops anything already known,<br/>applies my preferences silently
    A-->>U: Only new results
    opt Irreversible action (apply, book, email, buy, publish)
        A->>H: claim(item)
        H-->>A: CLAIMED, or REFUSED: another agent has it
    end
    A->>H: log_many(exactly the items it showed me)
    H-->>A: logged / ALREADY found by ChatGPT 2h ago
```

And the system behind it:

```mermaid
flowchart LR
  subgraph Agents
    C[Claude<br/>custom connector]
    G[ChatGPT<br/>developer mode]
    N[n8n<br/>HTTP / MCP node]
  end

  subgraph Worker["Cloudflare Worker"]
    direction TB
    AUTH["Auth<br/>key → agent identity<br/>rate limit per key"]
    MCP["MCP transport<br/>stateless streamable HTTP"]
    REST["REST transport<br/>/api/v1/&lt;tool&gt; + OpenAPI"]
    REG["Tool registry<br/>one schema + description per tool"]
    CORE["Core<br/>memory · activity log · briefing<br/>aliases + link matching · secrets filter"]
    ADMIN["Dashboard API"]
  end

  D1[(D1 / SQLite<br/>memories · actions · claims)]
  VEC[(Workers AI + Vectorize<br/>meaning search)]
  B[Browser<br/>Preact dashboard]

  C & G -->|MCP| AUTH
  N -->|REST or MCP| AUTH
  AUTH --> MCP & REST --> REG --> CORE
  CORE --> D1
  CORE --> VEC
  B --> ADMIN --> CORE
```

## Key design decisions

**Atomic claims.** The question "can I act on this?" is decided by a single conditional upsert on the item's row, in the same D1 batch (one serialized transaction) as the event that records the outcome. There's no read-then-write gap, so two agents claiming at the same instant get exactly one winner, and the loser gets a `REFUSED` result that tells it to stop, recorded in the item's history. Expired claims free themselves without a cron job, and `done` is terminal unless I reopen it from the dashboard. `scripts/race.ts` fires simultaneous claims from two agents against the live deployment, 10 rounds in a row: one winner and one `refused` event every time.

**Two layers: memory and activity log.** Facts ("only paid internships", "the deadline moved to Jan 9") and events ("ChatGPT found this posting", "Claude applied") behave differently, so they're stored differently. Memory is versioned and searchable by keyword and meaning. The activity log is append-only, and each item also has a current stage (`found`, `shortlisted`, `in_progress`, `done`, `failed`, `dismissed`) so a single query answers "may I show this to the user as new?".

**The secret-URL auth trade-off.** Claude custom connectors and ChatGPT developer mode only offer OAuth or no auth, so agents connect to `/mcp/<key>` with the key in the path. A URL secret is weaker than a header: it can leak through history or logs. I accepted that for now and limited the risk: 256-bit keys, constant-time comparison, Workers invocation logs turned off so URLs are never logged, a separate dashboard key, and one-command key rotation. OAuth 2.1 is the planned replacement.

**At most 2 calls per task.** Early on, agents made a call per item and felt slow. Now a task is one `briefing(topic)` at the start, which returns everything needed to choose in one database round trip, and one `log_many` at the end, which records the whole list in one transaction. The only call in between is `claim`, right before something irreversible. Every request logs its timing and returns a `Server-Timing` header, which is how I found that the meaning search inside briefing took 175 of its 200 ms; briefing now answers in about 45 ms.

**Silent use.** The hub is plumbing, so agents use it without asking permission, narrating ("let me check the hub…") or showing its output. When I state a decision they just acknowledge it naturally ("Got it, browser extension's next."). The only visible trace is a plain line when hub knowledge changes the answer, like "Skipped Zero to One since you've already seen it."

## What I learned from live testing with Claude and ChatGPT

I connected both to the deployed hub and used them for my real internship search, then fixed what broke at the hub level (server instructions, tool descriptions and responses) rather than by prompting each chat:

- **The tool descriptions are the product.** The model reads them as instructions. Vague descriptions got vague behavior; spelling out *when* to call a tool and *what to do with the answer* fixed most problems.
- **Agents asked permission to log, and logged too early.** They asked "should I save these?", logged before the list was final, and logged items they then dropped. The fix: log automatically, exactly the items presented, only once the list is final.
- **Agents checked too late.** They picked results first and only found the duplicates when logging. Now briefing comes before choosing, and a duplicate log answers "already found by ChatGPT 2h ago" so the mistake is visible.
- **The same thing has many names.** "coke-canada" vs "coca-cola", or one posting saved under two different item names. I added an entity alias table and link normalization (tracking parameters stripped; LinkedIn, Amazon, YouTube and arXiv links collapsed to their IDs), so the same posting is recognized whatever an agent calls it.
- **"Done" meant two things.** Agents marked postings `done` when they had only *found* them, which would have blocked real applications. That's why there are lifecycle stages now, and I migrated the existing data from done to found.
- **Stored preferences were ignored** until the briefing put them first, as a checklist.
- **Speed and tone matter as much as correctness.** One call per item was slow, and announcing every hub call was noise. That led to the two-call loop and silent use.
- **Free-tier details are real constraints.** Vectorize is eventually consistent, so near-duplicate detection also runs a lexical check, and search falls back to keyword-only if embeddings fail.

## What's next

- **Extension: check before you click.** The [browser extension](extension/) already adds hub context to ChatGPT and Claude messages; next it should warn before "Apply", "Book" or "Buy" on any site, and log it after.
- **OAuth 2.1** for the Claude and ChatGPT connectors, replacing the key in the URL, plus per-key scopes such as read-only keys.

---

# Technical reference

## Tools

Every tool is exposed as an **MCP tool** and a **REST endpoint** from a single implementation.

| Tool | Read-only | What it's for |
|---|:-:|---|
| `briefing(topic?)` | ✓ | The one call at the start of a task: for a project, its decisions and open work first; then preferences, deadlines, facts of the topic, live holds, and one line per known item of the topic (`<stage> <target>`). Without a topic: items of the last 30 days. One D1 round trip. |
| `remember(fact, topic, kind, replaces_id?)` | | Store one durable fact. `replaces_id` supersedes an old version. |
| `recall(topic?, q?, include_history?)` | ✓ | Hybrid keyword + meaning search over memory. |
| `forget(id)` | | Retire a wrong fact (kept as history). |
| `check(target, url?)` | ✓ | Stage and full history of one item, just before an irreversible action. Not for screening candidates (briefing covers that). |
| `claim(target, ttl_minutes?, note?, topic?, url?)` | | Atomically reserve an item before an irreversible action. Returns `REFUSED` if another agent holds it or already did it. |
| `log(target, status, note?, topic?, url?, ttl_minutes?)` | | Record one item's stage. Works without a prior claim; says "already found by X" for duplicates. |
| `log_many(items[], topic?)` | | The call at the end of a task: log up to 50 items at once, same rules as `log`, all writes in one D1 batch (one transaction, one round trip). Per-item result: logged, ALREADY known, or REFUSED. |
| `recent(limit?, agent?, status?, topic?, target_prefix?)` | ✓ | Latest events across agents. |

Items are named `verb:entity:item`, where the entity is the organization, person, product or place:

| Domain | Example target |
|---|---|
| Job search | `apply:shopify:backend-intern-w27` |
| Travel booking | `book:air-canada:yyz-sfo-2027-03-14` |
| Sales outreach | `email:acme-corp:jane-doe-intro` |
| Research | `research:arxiv:2403-01234` |
| Purchases | `buy:best-buy:sony-wh1000xm6` |
| Content publishing | `publish:linkedin:launch-post` |
| Project work | `build:the-hub:log-many`, `write:acme-corp:cover-letter` |

A malformed target is rejected with the format and a suggested correction. Each item can carry a `topic` (`job-search`, `travel`, `sales`, …) so briefings stay readable when the hub serves many domains.

### Lifecycle stages

| Stage | Meaning | Other agents |
|---|---|---|
| `found` | Presented to the user | Never present it as new |
| `shortlisted` | Kept for later | May bring it back (e.g. near a deadline), saying it was shortlisted |
| `in_progress` | Being worked on; a hold with a TTL (default 24h, max 7 days) | Hands off |
| `done` | Completed (applied, booked, sent, bought, published) | Never repeat it; only the dashboard can reopen it |
| `failed` | Attempted, did not work | Read the note before retrying |
| `dismissed` | Rejected by the user | Never present it as new |
| `released` | A hold given up | Free |

The hub also writes `claimed`, `refused` (a blocked duplicate) and `reopened`. A done item stays done when an agent later logs found, shortlisted or dismissed on it, and re-finding a shortlisted or dismissed item doesn't erase that decision: the event is recorded and the agent is told it was a duplicate.

Tool descriptions are written as instructions to the model: when to call each tool, and what to do with the answer. The MCP `initialize` response also carries the workflow below.

### Agent workflow (enforced by the server instructions and tool descriptions)

At most **2 hub calls per task**:

1. **Start:** one `briefing(topic)` before choosing anything. Drop items found, done, dismissed or held by another agent; shortlisted items may come back. Apply every preference.
2. **End:** once the list is final, one `log_many` with exactly the items presented, automatically.

Nothing in between, except `claim` before an irreversible action (and `remember` for a new lasting preference or decision). Agents use the hub and apply preferences **silently**: no asking permission, no narrating hub calls, no hub output, no mention of the hub. The only visible trace is one plain line when hub knowledge changes the answer in a way the user would want to know ("Skipped Zero to One since you've already seen it.").

**Project work** uses the same tools: the topic is the project name (`the-hub`), decisions and status go in `remember` (kind `decision` / `fact`), and work items like `build:the-hub:log-many` or `write:acme-corp:cover-letter` are logged `in_progress` / `done` with what is done or left in the note. `briefing("the-hub")` opens with the project's decisions and open work (including in-progress items whose hold lapsed).

### Same entity, same item

- **Entity aliases:** the entity part of every target is canonicalized on `check`, `claim` and `log`. Legal suffixes are stripped (`-inc`, `-ltd`, …), then the `entity_aliases` table is applied (`coke-canada` → `coca-cola`, `bank-of-montreal` → `bmo`, …). Each alias has a kind: organization, person, product, place or other. The hub owner manages aliases with `GET/PUT /api/admin/aliases` (`{alias, canonical, kind}`) and `DELETE /api/admin/aliases/<alias>`.
- **Links:** `url` (or the first URL in `note`) is normalized for any kind of item: host without www, no fragment, no tracking parameters (utm_*, ref, fbclid, gclid, …), and remaining parameters sorted. Hosts with many URL shapes for one page collapse to their ID: Amazon products (ASIN), YouTube videos, arXiv papers and LinkedIn jobs. If another item with the same verb already has that link, the hub uses the existing target, so `buy:amazon:x` and `buy:amazon:y` pointing at one product page are the same item.

## Architecture

See the diagrams in [How it works](#how-it-works).

### How a tool call flows

1. **Auth** turns the presented key into an identity (`claude`, `chatgpt`, `n8n`). The agent name a caller reports is never trusted, and the tools don't accept one.
2. **Transport.** MCP builds a stateless server per request. REST parses JSON or query params.
3. **`executeTool`** is the single shared path: write rate limit → zod validation (one shape of actionable error) → the core function → record the agent as seen.
4. **Core** functions are plain TypeScript over D1. Each returns structured data plus a compact text rendering written for an LLM.
5. **Timing.** Every `/mcp` and `/api/v1` request logs one JSON line (`msg: "request"`: agent, tools, outcome, `total_ms`, `auth_ms`, and per tool `rl_ms` + `run_ms`) and returns a `Server-Timing` header. Watch live with `npx wrangler tail`, or search Workers Logs in the Cloudflare dashboard for `"msg":"request"`.

### Data model

```
memories    id · fact · topic · kind · source_agent · source_key · created_at
            replaces_id · replaced_by · active · forgotten_at · forgotten_by
actions     id · target · agent · source_key · status · note · created_at · claim_expires_at   (append-only)
claims      target (PK) · state · holder_agent · holder_key · token · claimed_at · expires_at · updated_at
memories_fts  FTS5 external-content index over memories, kept in sync by triggers
agent_seen  last time each key touched the hub (dashboard chips)
meta        rev: a counter bumped by every write (cheap dashboard polling)
```

`source_key` is `<agent>:<first 8 hex of sha256(key)>`. It records exactly which key made each change, and distinguishes rotated keys, without ever storing the secret.

### The atomic claim

The decision is a **single conditional upsert** on the `claims` row:

```sql
INSERT INTO claims (target, state, holder_agent, token, expires_at, …) VALUES (?, 'claimed', ?, :my_token, ?, …)
ON CONFLICT(target) DO UPDATE SET state = 'claimed', holder_agent = excluded.holder_agent, token = excluded.token, …
WHERE claims.state IN ('released', 'failed', 'reopened')
   OR (claims.state = 'claimed' AND (claims.expires_at <= :now OR claims.holder_agent = excluded.holder_agent));
```

In the same D1 batch, which runs as one serialized transaction, the event insert reads the row back. If the stored token is mine, it writes `claimed`. Otherwise it writes `refused`, with "already done by X" or "claimed by X" as the note. So the winner, the loser and the history are decided together, and there is no read-then-write gap:

- Expired claims free themselves: the WHERE clause treats `expires_at <= now` as free, so no cron job is needed.
- `done` is terminal: it isn't in the "free" list. Only the dashboard's **Reopen** sets it back, and that records a `reopened` event.
- `log(done|failed)` on a free target writes the implicit claim event and the outcome in one transaction. It is blocked only when a *different* agent holds a live claim.

`scripts/race.ts` proves it against a live deployment. It fires two claims from two agents at the same instant, 10 rounds in a row. Every round has exactly one winner (either agent can win) and exactly one `refused` event in the target's history.

## Design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| **Cloudflare Workers + D1** (free tier) | No cold starts and never sleeps (Supabase's free tier pauses after a week idle, which is fatal for a demo link). SQLite's single writer makes the atomic claim simple and provably correct. | D1 is one region, so global writes add latency. Fine at agent request rates. |
| **One tool registry → MCP + REST + OpenAPI** | A tool's schema, description and annotations are defined once. The three surfaces can't drift apart. | The MCP server is built with the SDK's low-level `Server` (not `registerTool`), so validation errors keep the hub's own structured format. |
| **Stateless MCP, JSON responses** | Any isolate can serve any request; no Durable Objects or session affinity. Every tool answers in one shot. | No server-initiated notifications (not needed). |
| **Key in the URL path** (`/mcp/<key>`) | Claude custom connectors and ChatGPT developer mode only offer OAuth or no auth (Claude's header auth is a limited beta). | A URL secret is weaker than a header: it can leak via history or logs. Mitigations: 256-bit keys, constant-time comparison, Workers invocation logs disabled, our logs never include the URL, one-command rotation. **OAuth 2.1 is the planned upgrade.** |
| **`agent` dropped from `claim` and `log`** | Identity comes only from the key. A parameter we'd ignore would only mislead the model. | An agent can't act "on behalf of" another platform. That's intentional. |
| **Hybrid search behind a `SearchIndex` port** | FTS5 (bm25, porter stemming) is always available and immediately consistent. Embeddings (Workers AI + Vectorize, both free) add meaning matches. Results are merged by reciprocal rank fusion. | Vectorize is eventually consistent: new vectors can take minutes to become queryable on the free tier, as observed during setup. So near-duplicate detection runs both lexical (Jaccard) and embedding (cosine ≥ 0.9) checks. If AI or Vectorize fails, search silently degrades to keyword-only, and the tool interface never changes. |
| **Exact duplicates are no-ops; near-duplicates are stored with a warning** | Retries stay idempotent. A near-duplicate might be a real update, so the model is told how to use `replaces_id` instead of being blocked. | A careless agent can still create near-duplicates; the dashboard shows them. |
| **`claim` refusal is a normal result, not an error** | A model that sees `isError` tends to retry. `REFUSED … STOP` is an instruction, and for n8n `result.claimed` is a clean boolean to branch on. | Callers must read the result, not just the status code. |
| **Two-tier dashboard polling** | `/pulse` reads 1 counter row + agent last-seen every 3 s. `/snapshot` is fetched only when the counter moved. Polling pauses while the tab is hidden. | It isn't push, but it's live enough to demo and costs nearly nothing against D1's daily read limit. |
| **Secrets filter is conservative** | Memory is readable by every agent. It blocks passwords, API keys, tokens, card numbers (Luhn), SSNs, Canadian SINs (Luhn), passports and similar, and high-entropy strings. The error never echoes the value. | Occasional false positives. The error suggests storing a pointer instead ("the password is in my password manager"). |
| **Rate limiting with the Workers Rate Limiting binding** | 120 req/min per key overall, 30 writes/min per key. Free and simple. | Approximate by design (per-location, eventually consistent). Good enough to stop a runaway agent loop. |

## Security

- **Keys:** one per agent, created, rotated and revoked from the dashboard's **Agents** tab. The database stores only a SHA-256 hash (plus an 8-character fingerprint and the last 4 characters for display); a new key is shown once. Lookup is uncached, so a rotated or revoked key fails on its very next request. Older Worker secrets named `HUB_KEY_<AGENT>` still work for agents that have no database row yet and are imported on first use. A separate `DASHBOARD_KEY` protects `/api/admin/*`, which agent keys can't use.
- **Email capture:** read-only OAuth (Gmail `gmail.readonly`; Microsoft `Mail.Read`, `User.Read`, `offline_access`) with PKCE and a one-time state. Tokens are stored AES-256-GCM encrypted under the `TOKEN_KEY` secret. Only message metadata and the provider's short preview are read; only the extracted fact, sender domain, date and a link are stored. See [EMAIL_SETUP.md](EMAIL_SETUP.md).
- **Comparison:** SHA-256 digests, constant time, and every entry is checked (no early exit).
- **Attribution:** every memory and action stores the agent *derived from the key* plus the key fingerprint.
- **Errors:** one shape everywhere: `{ ok: false, error: { code, message, hint, field?, example? } }`. Over MCP the same body comes back as `isError` with a human-readable "How to fix:" line.

## Dashboard

A Preact + Tailwind single page served from the same Worker. The bundle is about 18 KB of JS gzipped, plus self-hosted Inter and JetBrains Mono. It's dark by default with a light toggle.

- **Top bar:** live indicator; one chip per agent in its own colour (Claude terracotta, ChatGPT green, n8n pink), showing when it last touched the hub.
- **Stats:** memories stored, actions today, open claims, duplicates blocked (tinted amber once anything has been blocked).
- **Activity feed:** live timeline grouped by day. Each row has the agent dot, status badge, monospace target, note and relative time. **Refused claims** get an amber rail, a shield badge and "Duplicate blocked: n8n tried to claim it. Already done by Claude." New rows fade in with a soft highlight.
- **Open claims:** countdown and draining progress bar in the holder's colour; turns amber under 5 minutes.
- **Memory:** fact cards grouped by topic, with a kind label, source agent and age. The **History** toggle shows replaced facts struck through, each linked to its replacement.
- **Filters:** agent, topic and status, plus one search box (`/` focuses it) across both layers. Memory search also asks the server for meaning matches, which get a "meaning match" tag.
- **Drawer:** click any item for full details and history.
- **Agents tab:** every agent with its colour, status, last seen, items found, duplicates blocked and memories saved. Create (key shown once with a copy button and the connector URL), rotate, revoke, recolour.
- **Connections tab:** connect Gmail or Outlook, **Sync now** or hourly, disconnect (revokes and deletes tokens), and a list of what was captured with links back to each email.
  - *Target:* state, advice, every event with the key that made it, **Release claim**, **Reopen** (done targets) and **Delete event**.
  - *Memory:* the version chain and **Forget**.
  - Every action is confirmed.

## Connecting each platform

Keys live in `.keys.local.json`, which is gitignored and created at setup. `<key>` below means that platform's key.

### Claude (custom connector)

Settings → **Connectors** → **Add custom connector**:

| Field | Value |
|---|---|
| Name | `The Hub` |
| Remote MCP server URL | `https://the-hub.<your-subdomain>.workers.dev/mcp/<HUB_KEY_CLAUDE>` |
| Advanced settings (OAuth client ID / secret) | leave empty |

Then enable it in a chat from the **+** → Connectors menu. Optionally set the read tools to "Always allow".

### ChatGPT (developer mode)

Settings → **Apps** (Connectors) → **Advanced settings** → enable **Developer mode**. Then **Create** / **Add custom MCP server**:

| Field | Value |
|---|---|
| Name | `The Hub` |
| Description | `Shared memory and action log for my AI agents. Call briefing first.` |
| MCP server URL | `https://the-hub.<your-subdomain>.workers.dev/mcp/<HUB_KEY_CHATGPT>` |
| Authentication | **No authentication** (the default is OAuth: change it before creating) |

Tick "I trust this application", then pick the connector from the **+** → Developer mode menu in a chat. ChatGPT honours `readOnlyHint`: `briefing`, `recall`, `check` and `recent` are read tools. The write tools (`remember`, `forget`, `claim`, `log`, `log_many`) need a confirmation per call where write actions are allowed. Plan support for MCP write actions varies.

### n8n

- **HTTP:** create a **Header Auth** credential named `Hub key (n8n)` with Name `x-hub-key` and Value `<HUB_KEY_N8N>`. Then import [`examples/n8n-workflow.json`](examples/n8n-workflow.json): briefing → claim → *Claimed?* → work → log done, with a skip branch when refused.
- **MCP:** in the MCP Client Tool node (for an AI Agent node), use endpoint `https://the-hub.<your-subdomain>.workers.dev/mcp`, transport HTTP Streamable, and Header Auth with the same credential.
- **OpenAPI:** `/openapi.json` describes every endpoint, for n8n's OpenAPI tooling or Zapier.

### Meta Muse

Muse adds the hub as a custom connector with the key in an `x-hub-key` header, entered through its credential prompt. See [MUSE_SETUP.md](MUSE_SETUP.md).

### Browser extension (ChatGPT and Claude on the web)

See [extension/README.md](extension/README.md). It uses its own `extension` agent key.

### Anything else (curl, Zapier, a local model)

```bash
curl -s https://the-hub.<your-subdomain>.workers.dev/api/v1/briefing?format=text -H "x-hub-key: $KEY"
curl -s -X POST https://the-hub.<your-subdomain>.workers.dev/api/v1/claim \
  -H "x-hub-key: $KEY" -H "content-type: application/json" \
  -d '{"target":"apply:shopify:backend-intern-s27","note":"submitting now"}'
```

Read tools accept `GET` with query parameters as well as `POST`. Add `?format=text` to get the compact text rendering.

## Team mode

One hub, one team. The owner signs in with `DASHBOARD_KEY`; teammates join through an invite. The dashboard has a **Team** tab (people, invites, what you share); opening an invite link shows the join page, and teammates sign in with the personal key it gives them. Teammates see no Connections tab.

- **Private by default.** What a person's agents record is visible only to that person until they share the topic. Sharing is per person and per topic, and unsharing works from the next read. Items without a topic can't be shared. The owner has no special view into private work.
- **Duplicates are blocked across the whole team.** For a private item an agent learns only that it is done or held, by whom and when. Note, topic, receipt, contact, link and any other item name stay hidden. Stages (`found`, `shortlisted`, `dismissed`) are personal.
- **Attribution.** Events, holds, facts and ledger rows record person and agent. A teammate's agent is `sam/claude`, so everyone can have a `claude`; to its own person it is just `claude`.
- **Facts** in a shared topic can be read by the team but changed only by their author. A teammate's preference shows up as a fact with their name, never as one of yours.

| Dashboard API (`/api/admin/team`) | Who | |
|---|---|---|
| `GET /` | all | people, shared topics, your own topics; invites for the owner |
| `PUT /topics/<topic>` `{shared}` | all | share or unshare your work in a topic |
| `PUT /me` `{name}` | all | display name |
| `POST /invites` `{expires_hours?, for_user?}` | owner | one-time link, 72 h by default, 7 days at most; `for_user` replaces a lost login key |
| `DELETE /invites/<id>` | owner | revoke |
| `POST /people/<handle>/remove` | owner | login and agent keys stop at once; their work stays blocked |

`POST /api/join` `{token, handle, name?}` accepts an invite and returns the personal login key once. `POST /api/join/check` `{token}` looks at an invite without using it.

**Deploying and undoing.** The Worker runs with or without migration 0009, so either can go first. To undo, roll the database back first (`node scripts/db.ts rollback 0009 --remote`), then deploy the previous Worker: that version has no privacy rules and would show teammates' rows to the owner's agents. Rolling back deletes teammates' logins, facts and events. What they finished or hold stays blocked.

## Audit log and weekly summary

Needs migration 0010. The dashboard has an **Audit** tab (filter by person, agent, topic, status and date; export CSV or JSON) and a weekly summary card on the Overview. Members see their own work and shared topics. The owner also sees that teammates did something private, as a person and a time, and nothing more. Nothing is emailed.

| Dashboard API (`/api/admin`) | Who | |
|---|---|---|
| `GET /audit?person&agent&topic&status&from&to&before&limit` | all | newest first, up to 200 a page; continue with `before=next_before` |
| `GET /audit/export?format=csv\|json` | all | same filters, up to 10,000 rows; `x-hub-truncated-before` if cut. Cells that look like formulas are prefixed with `'` |
| `GET /summary?week&offset` | all | the week containing `week`; `offset` = your minutes east of UTC |
| `GET /settings`, `PUT /settings` | read all, write owner | week start, sections, connectors |

The log is not tamper-proof: the owner's delete and purge remove the events with the rows, and leave a note that they did.

**Deploying and undoing.** The Worker runs with or without 0010. To undo, `node scripts/db.ts rollback 0010 --remote` (before rolling back 0009). Item and fact history stays in `actions` and `memories`; team, admin and connector events and settings are lost.

How to add tools, event kinds, export formats, summary sections and connectors: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/CONNECTORS.md](docs/CONNECTORS.md).

## Setup (deploy your own)

Requires Node 22+ and a free Cloudflare account.

```bash
npm install
npx wrangler login
npx wrangler d1 create the-hub                 # put the id in wrangler.jsonc
npx wrangler vectorize create the-hub-memories --dimensions=384 --metric=cosine
npm run db:migrate                             # applies migrations/ to the remote D1

# one key per platform + the dashboard key (any HUB_KEY_<NAME> registers an agent)
node -e 'const c=require("crypto"),k=()=>c.randomBytes(32).toString("base64url");require("fs").writeFileSync(".keys.local.json",JSON.stringify({HUB_KEY_CLAUDE:"hub_claude_"+k(),HUB_KEY_CHATGPT:"hub_chatgpt_"+k(),HUB_KEY_N8N:"hub_n8n_"+k(),DASHBOARD_KEY:"hub_dash_"+k()},null,2))'
npm run deploy
npx wrangler secret bulk .keys.local.json
```

Local development: put the same keys in `.dev.vars` as `NAME=value` lines, run `npm run db:migrate:local`, then `npm run dev`. Vectorize has no local mode, so local search is keyword-only. That's the fallback path, which is useful to exercise anyway.

Schema changes go in a new numbered file in `migrations/`, applied with `npm run db:migrate`.

## Verification

`npm test` runs every suite against its own throwaway local hub, side by side: the tools, races (20 at once), team privacy, invites, the `person_items` trigger, migrations and rollbacks (also on a copy of the newest file in `backups/`), the backup commands, this Worker on the old schema and the previous Worker on the new one. `npm test -- team invites` runs only those.

Checks against a running hub (local or deployed):

```bash
HUB_URL=https://the-hub.<your-subdomain>.workers.dev npm run verify   # 136 checks, cleans up its own data (default URL: http://localhost:8787)
node scripts/race.ts <url> 10      # two simultaneous claims × 10 rounds: exactly one winner, one 'refused' event each
npm run seed                       # fills the LOCAL dev database with the made-up demo story (wipes it first)
```

## Project structure

```
src/
  index.ts                 routing, auth, error boundary (Hono)
  env.ts                   bindings, Caller, HubContext
  auth/keys.ts             HUB_KEY_* discovery, constant-time compare, fingerprints
  auth/login.ts            dashboard logins and invites
  core/                    the shared implementation
    actions.ts             check · claim · log · recent · reopen · force-release
    memory.ts              remember · recall · forget · version chains · reindex
    visibility.ts          who may see what (the only copy)
    team.ts                people and agent names
    events.ts              the event envelope · audit.ts reads it
    export.ts              export formats · summary.ts weekly summary
    connectors.ts          links to outside systems (off by default)
    briefing.ts            briefing assembly + compact text rendering
    targets.ts             verb:entity:item validation with suggestions
    resolve.ts             entity aliases + link normalization
    sensitive.ts           secrets / card / ID detection
    errors.ts              HubError, the one error shape
  search/                  SearchIndex port: keyword (FTS5), vector (Workers AI + Vectorize), hybrid (RRF)
  tools/registry.ts        the 9 tools: schema, model-facing description, annotations
  tools/execute.ts         the one execution path (rate limit → validate → run → seen)
  transport/               mcp.ts · rest.ts · openapi.ts
  admin/                   dashboard API: routes · agents · team · audit · summary
migrations/                D1 schema migrations
rollback/                  their undo scripts
test/                      npm test
web/                       Preact + Tailwind dashboard
scripts/                   verify · race · seed (demo data)
docs/                      ARCHITECTURE · CONNECTORS · dashboard screenshot
examples/n8n-workflow.json
```

## Limits (Cloudflare free tier)

100k requests/day, 10 ms CPU per request (I/O wait excluded), D1 5M rows read / 100k written per day, Workers AI 10k neurons/day, and Vectorize 5M stored dimensions (about 13k memories at 384-d). A dashboard left open costs about one D1 row read per poll.

## Roadmap

Browser extension · OAuth 2.1 for Claude/ChatGPT connectors (replacing the path key) · per-key scopes (read-only keys) · webhooks on `done`/`refused` · Zapier app from `/openapi.json`.

## Salesforce (optional)

Before an agent contacts someone, the claim can warn that a teammate was in touch recently; after it is done, a Task can be added to the Contact or Lead once the owner approves. Off until you turn it on. Setup: [docs/SALESFORCE.md](docs/SALESFORCE.md).

## License

[MIT](LICENSE) © Cole Lieberman
