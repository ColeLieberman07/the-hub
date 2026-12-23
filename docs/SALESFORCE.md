# Salesforce

Optional. Needs database migration 0011 and four Worker secrets. Everything is off until the hub owner turns it on in the dashboard (Connections).

## What it does

- **Before contacting.** When a claim of an `email:`, `call:`, `message:` or `contact:` item with a `contact` address wins, the hub looks that address up in Contacts and unconverted Leads. A finished Task in the last 14 days (configurable) adds a warning to the claim. It waits at most 3 seconds; on any failure the claim succeeds and says `Salesforce not checked.`
- **After it is done.** With writes on, a new `done` that has a receipt and a contact is queued. The owner approves the first write per contact; later ones go by themselves until revoked. The Task holds the item name, person, agent, date and receipt. Notes are never sent.
- **Who is told what.** The owner's agents see the record owner and status. A teammate's agents see only that there was recent activity, and how long ago. A teammate's private item is never looked up, queued or written; this is checked when queued and again before sending.

Only Tasks count as activity (not Events or meetings), and the hub's own Tasks are left out.

| Records with that address | Lookup | Write |
|---|---|---|
| none | says so (owner only) | marked "no match"; nothing is created |
| one | used | used |
| one Contact and a Lead | newest activity of both | the Contact |
| several Contacts, or several Leads | newest activity | the owner picks once |

## Set up (use a Developer Edition org for testing)

1. **Run-as user.** A user of its own with the least access: API enabled, read Contact, Lead and Task, create Task.
2. **External Client App.** Setup → External Client Apps: enable OAuth with the `api` scope, turn on the Client Credentials Flow, and set that user as Run As.
3. **Secrets**, with `npx wrangler secret put <NAME>` (locally: `.dev.vars`, which is gitignored):
   - `SF_LOGIN_URL`: the org's My Domain, `https://<name>.my.salesforce.com`
   - `SF_CLIENT_ID`, `SF_CLIENT_SECRET`: from the app
   - `SF_ORG_ID`: Setup → Company Information. A sign-in to any other org is refused.
4. Apply migration 0011 (`npm run db:backup -- --remote`, then `npm run db:migrate`), deploy, then in the dashboard: **Test connection**, turn lookups on, and turn writes on when you want them.

The token is kept in memory only. No secret, token or Salesforce response is stored or logged.

## When things go wrong

- After 3 failures in a row, calls pause for 5 minutes. Claims go on.
- At 80% of the org's daily API allowance lookups stop, at 90% writes wait.
- A failed write is retried after 5 minutes, 30 minutes, 2 hours and 12 hours (the hourly run picks it up), then shows as failed with a retry button. Before every send the hub looks for the Task by its reference, so a retry does not create a second one.
- A request sends at most 3 writes itself; the hourly run sends 8.
- If the Worker stops between `done` and queueing, that write is lost.

## Live smoke test

`node scripts/salesforce-smoke.ts --run` checks sign-in, lookup, write and find against a real Developer Edition org with a made-up Contact (`smoke-test@example.com`), then deletes what it created. It refuses any other org or edition. For the test only, give the run-as user a permission set that can create and delete Contacts and delete Tasks, and remove it afterwards.

## Undo

`npm run db:rollback -- 0011 --remote` removes approvals, the queue and the switches. Tasks already in Salesforce stay. To only stop it, turn the switches off.
