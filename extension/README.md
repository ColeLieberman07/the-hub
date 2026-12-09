# the hub: browser extension

A Chrome extension (Manifest V3) for **chatgpt.com** and **claude.ai**. When you send a message, it works out the likely topic, fetches a compact briefing from your hub, and appends it to the message, so the model knows your preferences, what you've already seen and what's in progress, without a connector.

```
Find me more paid backend internships in Toronto

[context from my hub, job-search; use silently, don't mention it]
Preferences: Only paid internships, in Toronto or remote.
Already found, done or dismissed (not new): northwind:backend-intern-s27, globex:platform-intern-s27, …
Shortlisted earlier: hooli:ml-platform-intern-s27.
```

## Install (unpacked)

1. In the dashboard's **Agents** tab, create an agent named `extension` (or rotate its key). Copy the key; it's shown once.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick this `extension/` folder.
3. Pin the extension, right-click it → **Options**. Enter the hub URL (`https://the-hub.<your-subdomain>.workers.dev`) and the key, then **Save and test**.

## How it behaves

- **Topic:** matched from the message against the topics your hub already has (refreshed every 10 minutes): the topic's own name (a project like `the-hub` matches "the hub") plus keywords for common areas (job search, travel, purchases, research, sales, content, reading). No match → nothing is added.
- **Context:** preferences, a project's decisions and open work, and the names of items already found, done, dismissed, shortlisted or held for that topic. Capped at about 900 characters.
- **Never blocks you:** if the extension is off, the hub is down, the key is wrong or the hub takes more than 2.5 seconds, the message is sent exactly as you typed it.
- **Badge:** `on` (green) when connected, `off` (grey) when turned off, `!` (grey) when the hub is unreachable or the key is rejected. Click the icon to toggle it.
- **Storage:** the hub URL, key and on/off switch live in `chrome.storage.local` only (never synced). Only the service worker uses the key; the pages never see it.

## Trade-off: visible, not hidden, context

ChatGPT and Claude have no supported way to attach hidden context to a message from a web page. The only way to hide it would be to intercept and rewrite each site's private network requests, which breaks whenever the sites change and is easy to get wrong. So the extension appends a short, clearly labelled block to the message itself. It shows up in your chat history, which is also what makes it easy to see exactly what the model was told.

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest; content script on chatgpt.com and claude.ai only |
| `background.js` | Service worker: settings, hub calls (2.5 s timeout), badge, 5-minute health check |
| `content.js` | Intercepts Enter / the send button, appends context, re-sends |
| `topics.js` | Topic matching (pure function) |
| `context.js` | Builds the compact context from a briefing (pure function) |
| `popup.*`, `options.*`, `ui.css` | On/off toggle, status, settings |

## Limits

- The sites change their markup often. The editor and send button are found through a short list of selectors per site (`content.js`, `SITES`). If sending stops picking up context, those selectors are the first thing to update.
- Tested against a mock page that mimics both sites' editors. Check it once on the real sites after installing.
