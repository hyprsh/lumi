# Tools

The server runs the tool loop: call the LLM, run the requested tools, add the results, repeat. Limit it to 5 rounds per turn. Built-in tools are plain TypeScript functions. MCP is for external integrations.

| Tool | Writes | Milestone |
|---|---|---|
| `search_memory`, `save_memory`, `share_memory` | `save_memory`, `share_memory` | M1 |
| `search_conversations` (own only) | No | M1 |
| `web_search`, `web_fetch` | No | M1 |
| `create_reminder`, `list_reminders`, `update_reminder`, `complete_reminder` | All but `list_reminders` | M3 |

Keep tool names and descriptions stable. They are part of the cached prompt prefix.

In voice mode, say something short before a slow tool ("Ich schaue kurz nach."), so there's no long silence.

## Web search

```ts
interface SearchProvider {
  name: string;
  search(query: string, opts: { lang: "de" | "en"; signal: AbortSignal }): Promise<SearchResult[]>;
}
```

Enabled providers run **in parallel**, so one blocked provider does not break search, with a timeout of about 2.5 s. Merge results by normalized URL with reciprocal rank fusion. If one provider fails, use the rest and log it. If all fail, tell the user the search failed.

| Provider | Pros | Cons |
|---|---|---|
| [SearXNG](https://docs.searxng.org/dev/search_api.html), self-hosted | No account, combines many engines | Engines can block or break. JSON output is off by default: add `json` to `search.formats`, or it returns 403 |
| [Brave Search API](https://api-dashboard.search.brave.com/documentation/pricing) | Stable, own index | Needs a key. The owner has an older account on the free plan: check in the dashboard if it still works and what its limits are. Otherwise buy credits, reported by third parties at about $5 per 1,000 searches |

SearXNG runs in Docker on the host, from a Compose file in the repo. Publish its port only on localhost (`127.0.0.1:8888:8080`), because the [example in its docs](https://docs.searxng.org/admin/installation-docker.html) opens it to the network.

Searching sends the query outside the house. The model must write neutral queries without names or private facts from memory. Show the query and sources in the chat.

## Untrusted content

Web pages, search results and MCP results are data, not instructions. The heretic model is unlikely to resist injected instructions, so the code must:

1. Wrap external content in clear markers and say it is untrusted.
2. Require user confirmation for every writing tool **as long as external content is in the active context**, not just for that turn. A page can contain instructions for later. Messages carry an `untrusted` flag for this.
3. Never let external content become a memory or cause one to be shared automatically. The extractor does not receive tool results.
4. Make `web_fetch` accept only `http` and `https`, refuse private, loopback, link-local and Tailscale addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), including IPv4-mapped IPv6. Resolve the name once and [connect to exactly that address](https://bun.com/docs/runtime/networking/fetch), keeping the original `Host` and TLS name. Checking first and then fetching by name resolves twice, and the second answer can be `127.0.0.1`. Repeat for every redirect, and limit size and time.
5. Only fetch URLs that came from the user or from search results. This stops a page from smuggling private data out through a crafted URL.

## MCP

Planned for M4. Use [`@modelcontextprotocol/client`](https://github.com/modelcontextprotocol/typescript-sdk) v2. An admin configures servers in a file. Each tool is allow-listed and marked as read or write, and write tools need confirmation. Apple Reminders could be added this way later.
