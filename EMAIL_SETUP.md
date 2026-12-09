# Email capture setup (Gmail and Outlook)

The hub can read your inbox **read-only** and keep the emails that matter: application confirmations, interview invites, rejections, deadlines, bookings and receipts. Each one becomes an item or a memory under the agent `email`. Only the extracted fact, the sender's domain, the date and a link back to the email are stored. Full emails are never stored, and the model only sees the subject, the sender's domain and the provider's ~200-character preview. Sign-in codes and password emails are skipped before the model sees them.

Everything is built and deployed. What's left is registering an OAuth app with Google and/or Microsoft (about 10 minutes each) and adding four secrets.

Throughout, `HUB` means your hub's URL: `https://the-hub.<your-subdomain>.workers.dev`. The exact redirect URIs (also returned by `GET /api/admin/email` as `redirect_uri`) are:

- Gmail: `HUB/oauth/callback/gmail`
- Outlook: `HUB/oauth/callback/outlook`

`TOKEN_KEY` (encrypts the stored OAuth tokens) is already set on the live Worker.

---

## Gmail (Google Cloud)

1. Go to <https://console.cloud.google.com/> and sign in with the Google account you want to connect.
2. Top bar → project picker → **New project**. Name: `the-hub`. Click **Create**, then select the project.
3. Left menu → **APIs & Services** → **Library**. Search **Gmail API** → click it → **Enable**.
4. Left menu → **APIs & Services** → **OAuth consent screen** (in newer consoles: **Google Auth Platform** → **Branding**). Click **Get started**.
   - App name: `the hub`. User support email: your address. **Next**.
   - Audience: **External**. **Next**.
   - Contact email: your address. **Next** → agree → **Create**.
5. **Audience** (left menu) → under **Test users** click **Add users** → add the Gmail address you'll connect → **Save**.
   Leave the app in **Testing**. Only listed test users can sign in. Note: in Testing mode Google expires refresh tokens after **7 days**, so you'll need to click Connect again weekly. To avoid that, click **Publish app** (Google may show an "unverified app" warning on sign-in for the gmail.readonly scope; as the only user you can click **Advanced → Go to the hub**).
6. **Data access** (left menu) → **Add or remove scopes** → filter for `gmail.readonly` → tick `.../auth/gmail.readonly` → **Update** → **Save**.
7. **Clients** (left menu; older consoles: **Credentials** → **Create credentials** → **OAuth client ID**) → **Create client**.
   - Application type: **Web application**. Name: `the-hub`.
   - **Authorized redirect URIs** → **Add URI** → `HUB/oauth/callback/gmail` (exact, no trailing slash).
   - **Create**. Copy the **Client ID** and **Client secret** shown.
8. In a terminal in the project folder:
   ```
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```
   Paste each value when asked. The Worker picks them up immediately, no redeploy needed.

## Outlook (Microsoft Entra / Azure)

1. Go to <https://entra.microsoft.com/> (or <https://portal.azure.com/> → **Microsoft Entra ID**) and sign in. A personal Outlook.com account works; it gets a free default directory.
2. Left menu → **Applications** → **App registrations** → **New registration**.
   - Name: `the hub`.
   - Supported account types: **Accounts in any organizational directory and personal Microsoft accounts**.
   - Redirect URI: platform **Web**, URI `HUB/oauth/callback/outlook`.
   - **Register**.
3. On the app's **Overview**, copy the **Application (client) ID**.
4. Left menu → **Certificates & secrets** → **Client secrets** → **New client secret**. Description `the-hub`, expiry **24 months** → **Add**. Copy the **Value** right away (it's shown once; not the Secret ID).
5. Left menu → **API permissions** → **Add a permission** → **Microsoft Graph** → **Delegated permissions** → tick **Mail.Read**, **User.Read** and **offline_access** → **Add permissions**. (Nothing that can send or change mail.)
6. In a terminal in the project folder:
   ```
   npx wrangler secret put MS_CLIENT_ID
   npx wrangler secret put MS_CLIENT_SECRET
   ```
7. Put a reminder in your calendar for the secret's expiry date. When it expires, create a new one and repeat step 6.

## Connect and test

1. Open the dashboard → **Connections**. The Connect button for each provider you set up is now enabled.
2. Click **Connect Gmail** (or Outlook), sign in, and approve read-only access. You land back on the dashboard with a "connected" message.
3. Click **Sync now**. The first sync looks back 7 days and reads at most 20 emails per click; if it says "more waiting", click again.
4. Check **Recently captured**: each row has the category, the fact, the sender's domain, the date and an **Open email** link. The facts are also in the Overview (agent `email`) and in every agent's briefing.
5. Want it automatic? Tick **Sync hourly** on that account. Default is manual only.

Dry run without a mailbox (dashboard key required):
```
curl -X POST HUB/api/admin/email/preview -H "authorization: Bearer <DASHBOARD_KEY>" -H "content-type: application/json" \
  -d '{"messages":[{"from":"Acme <jobs@acme.com>","subject":"Thanks for applying","preview":"We received your application for Data Intern."}]}'
```

## Disconnect

**Disconnect** deletes the stored tokens and read-markers at once. For Gmail it also revokes the grant at Google. Microsoft has no API for that on personal accounts, so also remove **the hub** at <https://account.live.com/consent/Manage> (personal) or <https://myapps.microsoft.com> (work/school). Facts already captured stay. Forget them from the dashboard if you want them gone.

## How it maps

| Email | Becomes |
|---|---|
| Application confirmation | item `apply:<company>:<role>`, stage **done**, topic `job-search` |
| Rejection | same item, stage **failed** (if that's refused, a memory instead) |
| Interview invite | memory, kind **deadline** when it has a date, topic `job-search` |
| Deadline | memory, kind **deadline** |
| Booking | item `book:<company>:<what>`, **done**, topic `travel` |
| Receipt | item `buy:<merchant>:<what>`, **done**, topic `purchases` |

Every fact passes the same secrets filter as everything else, and reference codes, order numbers and long digit runs are stripped before storing.
