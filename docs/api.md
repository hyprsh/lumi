# API

Contract between the app and the server. Draft until M1 is finished. Change this file in the same commit as the code.

- JSON in camelCase. Times are ISO 8601 in UTC.
- `Authorization: Bearer <device token>` on everything except `POST /api/pair` and `GET /api/health`. The browser test page gets an `HttpOnly`, `SameSite=Strict` cookie instead, because browsers cannot set WebSocket headers. For cookie requests the server wants proof that they come from its own page: `Origin` must match `Host`, or without `Origin` (same-origin GET) `Sec-Fetch-Site: same-origin`. WebSocket upgrades always need a matching `Origin`. Bearer requests are not checked.
- Every answer the server builds (JSON, errors, `204`, the event stream, a refused WebSocket upgrade) carries `Cache-Control: no-store`, so no cache, such as the app's on-disk one, keeps family data.
- Request bodies must be `Content-Type: application/json`, else `400`. That forces a CORS preflight for web pages.
- Bun closes connections after 10 quiet seconds by default. Turn that off for streams with `server.timeout(req, 0)`, and send an SSE comment every 5 seconds.
- Errors: `{ "error": { "code": "not_found", "message": "…" } }`. The app translates by `code`: `bad_request` 400, `unauthorized` 401, `forbidden` 403 (admin routes, cookie requests that don't prove the same origin, and making another member's family memory private), `not_found` 404, `reply_running` 409, `too_many_attempts` 429. In the chat stream: `llm_unavailable` (model server down or failing), `llm_timeout` (no first chunk within 120 s, or 30 s between chunks) and `tool_limit` (the model still asked for tools after the limit, see [tools.md](tools.md)). On the voice socket also `voice_unavailable` (the voice worker is not reachable or failed; fatal). Other people's data returns `404`, not `403`.

## HTTP

| Method and path | Purpose |
|---|---|
| `GET /`, `GET /<file>` | The [browser test page](voice.md#browser-test-page): only the files in `server/public/`, by exact name, else `404`. `Cache-Control: no-store`; every file has `Content-Security-Policy: default-src 'self'`, and the HTML has no inline script |
| `GET /api/health` | `{ "status": "ok" }`, or `503` with `{ "status": "degraded" }` while a checked component is down. Never triggers a check |
| `POST /api/pair` | `{ code, deviceName, platform?, cookie? }` → `{ token, user }`. With `cookie: true` the token goes only into the `lumi_token` cookie and the body is `{ user }`; that needs a matching `Origin` (else `403`, before the code is checked). At most 10 failed attempts a minute for the whole server, then `429`: ten wrong codes block pairing for everyone for that minute. With 49-bit codes that expire this is a brake, not the protection |
| `GET, PATCH /api/me` | Own profile, a **user** `{ id, name, role, locale, timeZone, voice }`: `role` is `admin` or `member`, `voice` `null` for the default (`eve`). `PATCH` takes `{ name?, locale?, timeZone?, voice? }` (an unknown locale or time zone is `400`) and returns the user |
| `GET /api/devices`, `DELETE /api/devices/:id` | Own devices, oldest first: `[{ id, name, platform, lastSeenAt, current }]`, `platform` as sent when pairing (`unknown` without), `lastSeenAt` updated at most once a minute, `null` if never, `current` true only for the device whose token made the request. Delete is `204` |
| `GET, POST /api/users`, `DELETE /api/users/:id`, `POST /api/users/:id/pairing-codes` | Admin only. `GET` lists all users (above), oldest first. `POST` takes `{ name, role?, locale?, timeZone? }` (`role` default `member`) and returns `201` with the user. A new user without `locale` gets the server's `LUMI_LOCALE` (default `de-DE`). Pairing codes give `201` `{ code, expiresAt, url }` (valid 15 minutes, once; a new code replaces the user's unused one) with `url` = `lumi://pair?server=…&code=…`. Deleting a user removes their private memories, conversations and devices and keeps the family memories they wrote, see [memory.md](memory.md#deleting-a-user), and ends their running replies and voice sessions. Deleting yourself is `400` |
| `GET /api/users/:id/deletion` | Admin only. `{ privateMemories, familyMemories, conversations, devices }`: what deleting the user removes, and the family memories it keeps, so the app can ask before it deletes |
| `GET /api/users/:id/devices`, `DELETE /api/users/:id/devices/:deviceId` | Admin only, such as for a lost phone. Devices as in `GET /api/devices`; delete is `204` |
| `GET, POST /api/conversations`, `DELETE /api/conversations/:id` | Own conversations, newest first: `{ id, title, updatedAt, running, preview }`. `running` is the `clientMessageId` of the message whose chat reply still runs, else `null` (also while a voice answer runs: it has none), so the app finds a reply after a restart and attaches with `POST /api/chat`. `preview` is the start of the newest user or assistant message with text, as plain text on one line without Markdown marks (headings, quotes, bullets, code marks, link syntax, and `*`, `_`, `~~` in pairs around text) and without control, direction and other format characters (the zero-width joiner of emoji stays), at most 120 characters as people count them, cut at the last space that fits with "…" (a comma, semicolon or colon before it is dropped) (a first word longer than that is cut inside the word); `""` without one. `POST` takes `{ title? }` and returns `201`. Deleting cancels the conversation's running replies without storing them |
| `GET /api/conversations/:id/messages?before=&limit=` | User and assistant messages with `id < before`, the newest `limit` (default 50, at most 200), oldest first: `{ id, role, modality, content, interrupted, createdAt, memories }`, assistant messages also `sources`. Tool results and assistant messages without text (they only asked for tools, or were cancelled before any text) are left out. `memories` lists the memories the message saved, updated or shared that the caller can still see, each a memory (below) with `previousContent` as its `memory` event showed it (`null` for an update that changed no text, and `null` once `changedSince` is true, since an Undo with the current `updatedAt` would pass its guard), `action` (`saved`, `updated` or `shared`: what this message did to it last) and `changedSince` (true if the memory changed again after that, by anyone: then offer no Undo). Entries of memories saved before this existed are always `changedSince: true`, since what happened to them since is unknown. An update by a later message shows under that message. A deleted memory has no entry: it is gone, so there is nothing to show or undo. `sources` lists the `sources` events of the turn's web searches and fetches (from the user message to the next one, also those of a failed attempt before a retry), in order, on the turn's last assistant message with text; `[]` on its other messages and without any |
| `GET /api/search?q=` | `{ messages, memories }`: up to 10 of the user's own messages `{ id, conversationId, role, modality, content, lang, createdAt }` and up to 10 memories visible to them, by keyword. Empty or missing `q` is `400` |
| `POST /api/chat` | Send a message, get an SSE stream |
| `POST /api/responses/:id/cancel` | Stop a reply, `204`. Only its owner, else `404` |
| `POST /api/confirmations/:id` | `{ approve: boolean }` for a pending tool call, `204`. Only the owner of the reply, and only once: someone else's, an unknown or an answered id is `404` |
| `GET /api/memories?scope=&tag=&q=` | Family memories and the caller's own, newest first. `scope` is `family` or `user` (own private), `tag` can be repeated and all must match, `q` searches by keyword only, best first |
| `POST /api/memories` | `{ content, scope, tags?, sensitive? }` → `201` with the memory. At most 5 tags, stored trimmed and lower-case |
| `PATCH /api/memories/:id`, `DELETE /api/memories/:id` | `{ content?, scope?, tags?, suggestedScope?, ifUpdatedAt? }` → the memory; delete is `204`. `suggestedScope` accepts only `null`, which dismisses the suggestion to share. `ifUpdatedAt` (for delete `?ifUpdatedAt=`) is the `updatedAt` the client last saw: if the memory changed since, the answer is `409` `changed` and nothing happens. Every write moves `updatedAt` forward by at least a millisecond, also when two come in the same one, so it works as a version; it can therefore be a few milliseconds ahead of the clock. Undo of a `memory` event must send it, so an earlier private wording is never written into a memory that was shared meanwhile. Any member may edit or delete a family memory; making it private is `403` for anyone but its author |
| `GET /api/memories/tags?scope=` | `[{ tag, count }]` over the visible memories, most used first |
| `GET, POST /api/lists`, `PATCH, DELETE /api/lists/:id` | M3 |
| `GET, POST /api/reminders`, `PATCH, DELETE /api/reminders/:id` | M3 |
| `GET, POST /api/routines`, `PATCH, DELETE /api/routines/:id` | M4. See [routines.md](routines.md) |
| `GET /api/routines/:id/runs`, `POST /api/routines/:id/run` | Recent runs, and run now. M4 |
| `PUT /api/devices/current/push` | APNs token and environment, push-to-start token, encryption key. M3 |
| `PUT, DELETE /api/live-activities/:id` | Update token of one activity, or report that it ended. M3 |

A **memory** is `{ id, scope, mine, content, previousContent, sensitive, suggestedScope, tags, createdBy, updatedAt }`, in the memory routes, `GET /api/search` and the `memory` event. `mine` is true if the caller owns it. `createdBy` is `user`, `tool` or `extractor`, and `null` once its author was deleted: the app shows "former member", and such a family memory can be edited or deleted but not made private. `suggestedScope` is `"family"` while the extractor suggests sharing a private memory, otherwise `null`, and always `null` for anyone but the owner; sharing it, editing its content or dismissing it clears it. Never the embedding or the owner's id. Someone else's private memory is `404` everywhere.

**Locale `de-CH`** (Swiss Standard German): such a user never gets a "ß", it is "ss" ("ẞ" "SS"), done in code (`server/src/swiss.ts`), whatever the model writes. Users with any other locale are unchanged.

- Written for the user and stored without ß: the reply (`delta`, the stored message, sentences and questions to the voice), the transcript of a spoken message, a conversation's title, memory text and tags the user writes (memory tools, `POST`/`PATCH /api/memories`, the extractor). The typed text of a message is stored as typed.
- Shown with ss, whoever wrote it or when: memories and tags in every response and event, messages (`GET …/messages`, `GET /api/search`, a replayed reply), titles, the `summary` of `confirm`, `title` and `query` of `sources` (also in the messages route), a conversation's `preview`, and the memory lines of the context block. Nothing stored is rewritten.
- Never converted: URLs, names of users and devices, ids. Tool results for the model stay as the tool returned them. A link the model writes into a reply is converted like any text.
- `?tag=strasse` also finds a relative's tag `straße`, and `GET /api/memories/tags` counts both as `strasse`. Keyword search finds both spellings for everyone (`ß` is indexed as `ss`).

## Chat stream

`POST /api/chat` with `{ conversationId?, clientMessageId, text, thinking? }` returns `text/event-stream`. `text` may be left out for a `clientMessageId` the user already sent, to attach or replay; for an unknown one that is `400`.

| Event | Data |
|---|---|
| `start` | `{ conversationId, userMessageId, responseId }` |
| `delta` | `{ text }` |
| `tool` | `{ id, name, status }`. Each call ends with `done`, `error` (unknown tool, invalid arguments, failed, or over the limit) or `declined` (a no, or no answer). Before that comes `running` if it runs, and `waiting` if it needs a confirmation. A no to a family `save_memory` saves it privately instead, unless the question was also asked because of untrusted content: it sends a `memory` event with scope `user` and ends with `done` without `running` (see [memory.md](memory.md#family-or-private)) |
| `confirm` | `{ confirmationId, tool, summary, decline }`. `summary` is a plain sentence in the user's language (German for a locale starting with `de`, in any case, else English) without ids that starts with the action, such as `Für die Familie speichern: „…“` or `Change: “…” becomes “…”`. Text the family will see is shown in full with its tags, also when automatic family saves are on; text that stays private is cut at a word. Line breaks of every kind in quoted text show as " ↵ ", control, direction and other format characters are left out, and a comma or semicolon in a tag is stored and shown as a space, so it reads as one action. `decline` says what a no does, so the button can say it: `keep_private` for the family save that is then saved privately, else `nothing`. The stream stays open until the user answers or it times out |
| `memory` | `{ memory, action }` after a memory tool changed something. Undo of `saved` deletes the memory; Undo of `updated` writes back `previousContent`, which is `null` when the update changed no text. `action` is `saved`, `updated`, `deleted` (then `memory` is only `{ id }`) or `shared` (also for making it private). The memory's `suggestedScope` tells the app to offer sharing it |
| `sources` | `{ query, items: [{ title, url }] }`: what a web search asked and found, also with no items; `{ items: [{ title, url }] }` without `query` for a page `web_fetch` read |
| `done` | `{ messageId, finishReason }` |
| `error` | `{ code, message }` |

- A new conversation is created without `conversationId`, titled with the first line of the text (any kind of line break ends it) without control, direction and other format characters, at most 60 characters as people count them, cut at the last space that fits with "…" (a comma, semicolon or colon before it is dropped) (a first word longer than that is cut inside the word); a line that is empty after that gives no title (`null`). `text` has at most 100,000 characters. Someone else's `conversationId` is `404`, and so is a known `clientMessageId` with another `conversationId` than its own. `thinking` defaults to `false`.
- Closing the connection does **not** cancel: the server finishes and saves the reply, so locking the phone doesn't lose it. A revoked device's stream closes at once; the reply is still saved.
- Repeating a request with the same `clientMessageId` never stores the message twice. While its reply runs, the stream attaches: `start`, one `delta` with the text so far (none if there is no text), the reply's `sources` events so far, its `memory` events so far for memories the user can still see, one `tool` event for a call that runs or waits right now (finished calls are not replayed), an open question (see below; replayed unless what it shows is no longer true), then live events. An open question whose text is no longer true (its memory was changed, deleted or made private meanwhile) is not shown again: it ends unanswered, the call does not run, and the stream gets its `tool` `declined` and the closing sentence. A saved reply, also a cancelled one, is replayed as `start`, one `delta` with the whole text of all its model calls (none if there is no text), `done`; a cancelled reply is never generated again. the replay's `finishReason` only tells `cancelled` and `stop` apart. After a failed attempt the reply is generated again if no later user message exists; it continues after any tool rounds that were stored. Otherwise the answer is `start` with `responseId: null`, then `done` `{ messageId: null, finishReason: "none" }`, and no reply is generated.
- One reply per conversation at a time: a new message while a reply runs in that conversation is `409 reply_running`, and nothing is stored. A voice answer counts as running until it has played or its interruption is stored.
- Cancel always stores an answer with `interrupted: true`, holding the text so far (possibly empty), and ends the stream with `done` `{ messageId, finishReason: "cancelled" }` naming it. A tool round in which a tool finished or started is stored first; see [tools.md](tools.md).
- On `error` the user message stays and no final answer is stored; completed tool rounds stay. Retry with the same `clientMessageId`.
- A pending confirmation is declined after 2 minutes, when the reply is cancelled and when the conversation is deleted. Closing the connection keeps it pending: a client that attaches again gets `tool` `waiting` and the `confirm` again.
- Answered questions are live-only: what a yes or a no to a family save did shows as the memory's entry in the messages route, and any other no leaves nothing to show.

## Voice socket

`WS /api/voice?conversationId=`. Binary frames are audio, text frames are JSON with a `type`. Authenticated like every route; the upgrade is refused with the usual HTTP errors: `401`, `403` for a cookie without a matching `Origin`, `404` for someone else's conversation. Without `conversationId` a new, untitled conversation is created and named in `ready`. A revoked device's socket closes.

**Audio:** mono PCM, 16-bit, little-endian.
- Device → server: 16 kHz, frames of 20–40 ms, no header. Audio before `ready` is dropped.
- Server → device: rate from `ready.outputSampleRate`, 24 kHz with Pocket TTS. Each frame starts with a 4-byte unsigned little-endian response number, so late audio from a cancelled reply can be dropped.

| Device → server | Data |
|---|---|
| `mute` | `{ muted }`. Muted audio is not passed to the worker |
| `playback` | `{ response, playedMs, finished }`. Sent with `finished: true` once the audio after `response.end` has played, and after a `speech.cancel` with how much of that response was played. `playedMs` must be a finite number ≥ 0, else `bad_request`; only sentences of which audio reached the device count |
| `confirm` | `{ confirmationId, approve }`. A spoken yes or no works too. An unknown or answered id is `error` `not_found` |
| `end` | Close normally |

| Server → device | Data |
|---|---|
| `ready` | `{ conversationId, outputSampleRate }`, then `state` `listening` |
| `state` | `{ state: "listening" \| "thinking" \| "speaking" \| "confirming" }` |
| `speech.started`, `speech.stopped` | `{}`: the worker heard speech begin, or the turn end. For showing and timing only; `speech.started` alone does not interrupt |
| `transcript` | `{ text, final, lang? }` from the user |
| `response.start`, `response.text`, `response.end` | `{ response, text? }`. `response.text` is one spoken sentence as written, before speech preparation |
| `speech.cancel` | `{ response }`. Drop buffered audio now |
| `tool`, `confirm`, `memory`, `sources` | As in chat |
| `error` | `{ code, message, fatal }`. After a fatal error the server closes the socket with 1011 |

- `response` is a number, new for each reply. After a `speech.cancel` nothing more of that number is sent. When the user talks over a spoken question, its audio is cancelled but the question stays open: the rest of the reply comes with a new `response.start`.
- A spoken turn is a chat turn: the transcript is stored as a user message with `modality: "voice"` and answered with thinking off, with the same memory and tools. Errors of the reply come as `error` with `fatal: false` (`llm_unavailable`, `llm_timeout`, `tool_limit`, and `reply_running` when a text reply runs in the same conversation); the session goes on. Invalid messages are `error` `bad_request`, not fatal.
- One voice session per user. A new one closes the old one. Closing the socket cancels a running reply; it is stored as interrupted with what was heard, see [voice.md](voice.md#what-is-stored).

## Voice worker socket

Local only, one socket per voice session, between server and worker. Same audio format.

| Server → worker | Worker → server |
|---|---|
| `start { lang?, voice? }` | `ready { outputSampleRate }` |
| binary microphone audio | `speech.started`, `speech.sustained`, `speech.stopped` |
| `speak { response, segment, text, lang }`, one sentence each | `transcript { text, final, lang? }` |
| `speak.end { response }` | binary speech audio, `segment.done { response, segment, durationMs }`, `speak.done { response }` |
| `cancel { response }` | `error { message }` |

- `start` comes first; audio before it is an `error`. `ready` comes at once; the voice loads on the TTS thread before the session's first segment. `voice` is a Pocket TTS voice, default `eve`; an unknown one is an `error` and no `ready`. `lang` (`de` or `en`) is copied into each `transcript`, because the recogniser does not report a language; without it `transcript` has no `lang`.
- `speech.started` after 64 ms of speech (two Silero chunks in a row), so a click does not count. `speech.sustained` once per utterance when it holds 160 ms of speech (5 chunks, not necessarily in a row): only this one interrupts Lumi, so a cough does not. `speech.stopped` and then `transcript` when the turn ended: Smart Turn said finished after about 200 ms of silence, or about 600 ms of silence passed (224 and 608 ms exactly, because silence is counted in 32 ms chunks), or the utterance reached 30 s. Speech before that continues the same utterance. Nothing recognised gives `speech.stopped` without `transcript`.
- `transcript` is always `final: true`: the worker recognises the whole utterance once, so it sends no partial transcripts.
- `response` is an integer from 0 to 2³²−1, never reused within a session (a cancelled number stays cancelled), and `lang` is `de` or `en`. `speak.end` comes once, after the last `speak` of the response. Each binary speech frame starts with the 4-byte unsigned little-endian `response`, like the device socket, so the server can forward it unchanged and drop late audio.
- Segments of all sessions share one TTS thread and are synthesised one at a time, in order, so a session's first audio waits for every segment other sessions have already queued (about 0.3–0.5 s per sentence). `cancel` stops synthesis within one audio chunk (80 ms of audio), drops queued segments, and nothing more is sent for that response, not even `speak.done`. Speech is detected and reported while audio is synthesised.
- Malformed messages and odd-length audio frames get an `error` and the session stays open. A model failure closes the session with code 1011; the log names only the exception type and where it happened, never its message.
