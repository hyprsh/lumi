# Decisions

Current decisions only. Change an entry in place when it changes.

| # | Decision | Why |
|---|---|---|
| 1 | Host is the Mac mini **M5 Pro, 64 GB** | It is the machine available. 307 GB/s memory bandwidth, so plan for 4-bit, not 8-bit |
| 2 | Server in **Bun + TypeScript** | See below |
| 3 | **No CloudKit** | See below |
| 4 | Voice worker in **Python** | `mlx-audio` gets new models there first, and Pocket TTS ships German there |
| 5 | **Heretic Gemma 4 26B-A4B** for every user | Owner's choice. Lumi therefore adds its own safeguards for writes and tools |
| 6 | LLM server chosen by benchmark: `mlx_vlm.server` or `mlx_lm.server` | Same chat API, but different features and bugs, see [models.md](models.md#llm-server) |
| 7 | Memories go **next to the newest user message**, not into the system prompt | Changing the system prompt discards the prompt cache for the whole conversation |
| 8 | **No vector extension.** Embeddings are BLOBs, compared in TypeScript | A family has thousands of memories, not millions. Apple's SQLite cannot load extensions |
| 9 | FTS5 with the **trigram** tokenizer, over original and normalized text | The default tokenizer does not find "kurs" in "Schwimmkurs" |
| 10 | The **model judges** family or private, within fixed rules | See [memory.md](memory.md#family-or-private) |
| 11 | Reminders and lists **live in Lumi** | Full control over voice, sharing and Live Activities. Apple Reminders may follow through MCP |
| 12 | Admins do not see private data in the app | Costs nothing and keeps trust |
| 13 | **Tailscale first, proxy-neutral** | Caddy must work later without code changes |
| 14 | Minimum **iOS 27 and macOS 27** | All family devices can run it. Live Activities are iOS only: ActivityKit needs macOS 27.3 |
| 15 | Web search through several providers in parallel | One blocked or failing provider should not break search |
| 16 | "Memory" and "reminder" never mix in code or UI | Both are "Erinnerung" in German |
| 17 | Memories live in **SQLite**, with a Markdown export | See below |
| 18 | **GitHub Actions uploads to TestFlight** | [`hyprsh/slk`](https://github.com/hyprsh/slk/blob/main/.github/workflows/ios-testflight.yml) already does this. See [app.md](app.md#distribution) |

## Bun or Swift for the server

| | Bun + TypeScript | Swift |
|---|---|---|
| For | Fast edit-run loop. SQLite, HTTP, WebSocket and tests built in. Mature MCP SDK. Server restarts don't reload models | Types shared with the app. Models could run in-process through `mlx-swift-lm` and `mlx-audio-swift`, removing Python. One signed Mac app |
| Against | Three languages in the repo. API types written twice | Slower builds. `mlx-audio-swift` is at 0.2.x. Its Pocket TTS entry points to an English-only model. A model crash would take the server down |

**Bun wins for now** because most of M0 and M1 is experimenting with prompts, memory and latency. The app depends only on [api.md](api.md), so either side can be replaced. Reconsider moving the voice worker to Swift after M1 if Python causes real problems.

SwiftUI is the app's UI framework in both cases and does not affect this choice.

## CloudKit

**For:** free sync and offline copies, sharing between iCloud accounts, works without Tailscale.

**Against, and decisive:**
- The server must read all data to search, extract memories and send reminders. CloudKit's server-to-server keys only reach the [public database](https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/SettingUpWebServices.html), not private or shared ones.
- Family data would leave the house.
- It would create a second source of truth next to SQLite.

If the app needs offline reading, add a local cache on the device.

## Memories: database or Markdown

| | SQLite | Markdown files |
|---|---|---|
| For | Access rules per memory in the query. Safe with several users and a background extractor. Tags, dates, embeddings and search in one place, updated together | Readable and editable in any editor. Easy history with Git. Works without Lumi |
| Against | Needs the app or an export to read | Family or private depends on file location, so one misplaced line leaks. Concurrent edits conflict. Still needs a search index that can go stale |

**SQLite is the only source of truth.** The main benefit of Markdown is being able to read and keep your data, and a one-way export gives that: one file per scope and user, grouped by tag. Edits happen in the app, not in the export.

Markdown works well for a single-user assistant that loads its whole memory file into the prompt. Lumi has several users and loads only a few memories per message.

## Open questions

| Question | Settled by |
|---|---|
| Which LLM server, model build and voices | M0 benchmarks |
| Is 1.2 s from end of speech to first audio reachable | M0 benchmarks |
| Where SearXNG runs. This Mac has no Docker | Web search issue in M1 |
| Voice with the iPhone locked, Siri and Action button | After M2 |
| Offline reading in the app | After M2 |
