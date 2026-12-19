# Architecture

```
iOS app ──────────HTTPS + WSS──▶ Tailscale Serve (later: Caddy) ──▶ server (Bun) ──▶ SQLite
                                                                      │
                                         ┌────────────────────────────┼─────────────────┐
                                         ▼                            ▼                 ▼
                                   LLM server (MLX)          voice-worker (Python)   APNs, web search,
                                   chat + embeddings         VAD, turn, STT, TTS     MCP servers
```

Everything left of APNs and web search stays on the host. Only the Bun server is reachable from the network. The LLM server and voice worker bind to `127.0.0.1`.

## Components

| Component | Owns | Does not own |
|---|---|---|
| `server/` Bun + TypeScript | Auth, users, conversations, prompts, tools, memory, reminders, routines, push, voice orchestration | Model inference |
| `voice-worker/` Python + uv | Audio in → speech events and text. Text in → audio | Conversation state, users, prompts, database |
| LLM server | OpenAI-compatible chat and embeddings | Anything Lumi-specific |
| `apple-app/` SwiftUI | UI, microphone, playback, echo cancellation, notifications | Business rules |

The LLM server is a third-party process. Chat and embeddings have separate URLs in the config, because they are two processes: `mlx-serve` holds one model per process, and the fallback `mlx_lm.server` has no embeddings.

- **Bun, not Swift, for the server:** fast to change while prompts, memory and latency are still experiments, and a model crash cannot take it down. The app depends only on [api.md](api.md), so this can change later.
- **Python for the voice worker:** `mlx-audio` gets new models there first, and Pocket TTS has German only there.
- **No CloudKit:** the server must read all data to search and remind, but CloudKit server keys only reach the [public database](https://developer.apple.com/library/archive/documentation/DataManagement/Conceptual/CloudKitWebServicesReference/SettingUpWebServices.html). It would also move family data out of the house.

## Budgets

Targets on the Mac mini until M0 confirms or corrects them. After that, missing one blocks a merge.

| What | Budget |
|---|---|
| End of speech to first audio | 1.2 s median, 2 s p95 |
| Interruption until Lumi is silent | 300 ms (continuous speech) |
| Memory search, 10,000 memories | 30 ms |
| All models loaded, with caches | 40 GB |
| `verify`, all checks | 60 s |

## Repo layout

```
server/         src/, test/, migrations/, public/ (browser test page)
voice-worker/   src/, tests/, pyproject.toml
apple-app/      project.yml (XcodeGen), Lumi/, LumiKit/ (package), LumiTests/; later LumiWidgets/, LumiNotificationService/
docs/
verify         all checks; `./verify apple-app` for the app, on macOS only
```

No shared-types package: [api.md](api.md) is the contract, and each side defines its own types.

## Data model

SQLite through `bun:sqlite`, WAL mode, one file. Times are UTC in milliseconds. Recurring reminders also store an IANA time zone.

| Table | Key columns |
|---|---|
| `users` | `id`, `name`, `role` (`admin`, `member`), `locale`, `time_zone`, `voice` |
| `devices` | `id`, `user_id`, `name`, `platform`, `token_hash`, `apns_token`, `apns_environment`, `push_to_start_token`, `push_key`, `last_seen_at` |
| `live_activities` | `id`, `device_id`, `reminder_id`, `update_token`, `ends_at` |
| `pairing_codes` | `code_hash`, `user_id`, `expires_at` |
| `conversations` | `id`, `user_id`, `title`, `context_start_message_id`, `extracted_until_message_id`, `updated_at` |
| `messages` | `id`, `client_message_id`, `conversation_id`, `response_id`, `role` (`user`, `assistant`, `tool`), `modality` (`text`, `voice`), `content`, `lang`, `context_block`, `tool_calls` JSON, `tool_call_id`, `untrusted`, `interrupted`, `created_at` |
| `message_memories` | `message_id`, `memory_id`. Which memories a context block or a stored `search_memory` result shows |
| `conversation_memories` | `conversation_id`, `memory_id`, `shown` (each different text and tags shown, one per line). Which memories a conversation showed; kept through edits and retags, so `web_search` keeps asking before it sends their words |
| `message_urls` | `message_id`, `url`. The result URLs of a stored `web_search`, which `web_fetch` may read |
| `message_sources` | `message_id`, `sources` JSON. The `sources` events of a stored web search or fetch result, shown again with the reply |
| `memory_changes` | `message_id`, `memory_id`, `action` (`saved`, `updated`, `shared`), `updated_at`, `previous_content`. What a user message did to a memory last, the memory's `updated_at` after it and the earlier text its event showed, so the chat shows the chip under that message and knows if it changed since. Rows from before it existed have `updated_at` 0: they always count as changed |
| `memories` | `id`, `scope` (`family`, `user`), `owner_user_id`, `content`, `previous_content`, `sensitive`, `suggested_scope` (`family` or null: the extractor suggests sharing it), `lang`, `embedding` BLOB, `embedding_model`, `source_message_id`, `created_by` (`user`, `tool`, `extractor`), `updated_at`, `untrusted` (written beside untrusted content without the user's yes, [tools.md](tools.md#untrusted-content)), `previous_untrusted` (the same for `previous_content`) |
| `memory_tags` | `memory_id`, `tag` |
| `lists` | `id`, `scope`, `owner_user_id`, `name` |
| `reminders` | `id`, `list_id`, `created_by_user_id`, `assignee_user_id`, `title`, `due_at`, `time_zone`, `recurrence`, `status`, `completed_at`, `notified_at` |
| `push_queue` | `id`, `device_id`, `reminder_id`, `kind`, `attempts`, `send_after` |
| `routines` | `id`, `scope`, `owner_user_id`, `title`, `instruction`, `recurrence`, `time_zone`, `next_run_at`, `status` (`active`, `paused`, `done`), `conversation_id`, `last_report` |
| `routine_runs` | `id`, `routine_id`, `started_at`, `result` (`sent`, `silent`, `failed`), `message_id` |
| `messages_fts`, `memories_fts` | FTS5, trigram tokenizer, original and normalized text |

- Every tool round is stored as its own rows, so the prompt can be rebuilt exactly.
- A family memory keeps `owner_user_id` as its author, until the author is deleted: then it is null (only family memories may have none).
- User, device, conversation, message and memory ids are never reused (`AUTOINCREMENT`), so an old id in a tool call cannot hit a newer row.
- Shopping items are reminders without a due time, in a list.
- `notified_at` is cleared whenever `due_at` changes, by a repeat or a snooze.
- `context_block` holds the current time and the memories attached to that message. See [memory.md](memory.md#context).

## Access rules

1. Every query for user data takes the authenticated `user_id` and filters on it in SQL. Never filter after loading.
2. A member sees their own conversations, their own private data, and all family data.
3. Any member may edit or delete a family memory. Only its author can make it private, because it then becomes the author's private memory.
4. An admin manages users and all devices, including revoking a lost phone. The app and API do not show other people's private data. Anyone who controls the Mac can still read the database file, and the family should know that.
5. The authenticated user comes from the device token. The model never supplies a user ID to a tool.

## Security

- **First admin:** created on the Mac with `bun run admin:create`, which prints a pairing code; `bun run admin:pair <name>` prints a new one for an existing user.
- **Pairing:** an admin creates a one-time code for a user, shown as a QR code containing the server URL and code. The device swaps it for a random token, stored in the Keychain. The server stores only a hash.
- **Proxy-neutral:** identity comes only from Lumi's own token, never from Tailscale headers or the network location. That lets Caddy replace Tailscale later without auth changes.
- **Failures are visible:** if a model process is down, the API returns a clear error. No silent fallback to another model.
- **Logs** never contain message text, transcripts, memories or tokens by default.

## Processes

`launchd` starts the processes and restarts them when they exit. It does not notice a hang, and model servers can accept connections while their generation thread is dead ([mlx-lm #1909](https://github.com/ml-explore/mlx-lm/issues/1909)). So the Bun server generates one token as a check when the model is idle, and restarts a hanging job with `launchctl kickstart -k`. Every 60 s it checks the chat model (one token, skipped while a reply runs), the embedding server (one embedding) and the voice worker (open and close the socket). A component is down after 2 failed checks in a row (timeout, refused connection or 5xx) and its job is restarted if `LUMI_*_JOB` names it, at most once in 5 minutes because a model needs time to load. `GET /api/health` returns the last result (`503` while a component is down) and never triggers a check.
