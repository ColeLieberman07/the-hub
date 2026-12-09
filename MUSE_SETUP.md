# Connecting Meta Muse to the hub

Muse adds remote MCP servers as **custom connectors** when you ask for one in chat. It can send a static key as a request header, entered through its **secure credential prompt**. That keeps the key out of the URL and out of your chat history, so it's the option used here. The hub accepts the key in an `x-hub-key` header (or `Authorization: Bearer <key>`) on its `/mcp` endpoint.

> Meta's own documentation on custom connectors is thin. The steps below follow Meta's Help Center ("ask Muse in chat to create a custom connector") and setup guides from several MCP vendors, which agree on the credential prompt. If your Muse shows different screens, the URL and header below are all it needs.

## What you need

From `muse-url.txt` (gitignored, in the project root):

- **MCP server URL:** `https://the-hub.<your-subdomain>.workers.dev/mcp`
- **Header name:** `x-hub-key`
- **Header value:** the key for the `muse` agent (`hub_muse_…`)

The `muse` agent was created in the dashboard's **Agents** tab. If the key is lost or leaks, rotate it there and update the connector.

## 1. Paste this message into Muse

Copy it exactly. It contains no secret:

```
Please create a custom connector for my remote MCP server.

Name: The Hub
MCP server URL: https://the-hub.<your-subdomain>.workers.dev/mcp
Transport: streamable HTTP
Authentication: API key sent in a request header named x-hub-key.

Ask me for the key through the secure credential prompt. I won't paste it into this chat.

The Hub is my shared memory and work log across my AI assistants. Once it's connected:
call briefing with my topic before suggesting or starting anything, apply my standing preferences
silently, never present items it lists as found, done or dismissed as new, and at the end call
log_many with exactly the items you showed me. Use it silently: don't announce or narrate hub calls.
```

Replace `<your-subdomain>` with the value from `muse-url.txt` before sending.

## 2. Enter the key

When Muse shows the credential prompt, paste the **header value** from `muse-url.txt`. If the prompt asks for the whole header value instead of just the key, enter `Bearer ` (with one space) followed by the key, and name the header `Authorization`.

**Never paste the key into the chat itself.** Anything in the chat stays in your history.

Only if Muse can't send a header at all: use the fallback URL from `muse-url.txt` (the key is inside the URL path, like the Claude and ChatGPT connectors). That's weaker, because URLs end up in more logs.

## 3. Test it (about one minute)

Send these to Muse, one at a time:

1. `Use The Hub: give me my briefing for job-search.`
   Expect a summary of your job-search preferences and the postings already found. Muse should not invent new ones from the list.
2. `Using The Hub, what am I working on in the-hub project?`
   Expect open work and decisions for the project.

Then open the dashboard: the **Agents** tab should show `muse` with a recent "last seen", and the top bar shows a Muse chip.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Unauthorized" / 401 | The key was pasted with extra spaces, or into the wrong field. Rotate the `muse` key in the dashboard and enter the new one through the credential prompt. |
| Muse says it can't reach the server | The URL must be the public `https://…workers.dev/mcp` address. Muse runs in Meta's cloud, so localhost URLs won't work. |
| Muse wants OAuth | The hub has no OAuth yet (it's on the roadmap). Tell Muse the server uses an API-key header instead. |
| Connected, but Muse never calls the hub | Start a new chat and mention "The Hub" in your request the first time. |

Sources used for the connector flow (third-party guides, not Meta documentation): [OpenReplay first look](https://blog.openreplay.com/meta-muse-first-look/), [AnythingMCP Muse guide](https://anythingmcp.com/guides/clients/muse), [Blotato Muse setup](https://www.blotato.com/meta-muse), [Sprites Muse MCP](https://www.sprites.ai/muse/mcp), [tokenrip on Muse custom connectors](https://tokenrip.com/blog/meta-muse-custom-connector), [Crosswalk Muse custom connector](https://crosswalk.to/agents/muse/custom-connector).
