# API

Contract between the app and the server. Draft until M1 is finished. Change this file in the same commit as the code.

- JSON in camelCase. Times are ISO 8601 in UTC.
- `Authorization: Bearer <device token>` on everything except `POST /api/pair` and `GET /api/health`. The browser test page gets an `HttpOnly`, `SameSite=Strict` cookie instead, because browsers cannot set WebSocket headers. For cookie requests the server wants proof that they come from its own page: `Origin` must match `Host`, or without `Origin` (same-origin GET) `Sec-Fetch-Site: same-origin`. WebSocket upgrades always need a matching `Origin`. Bearer requests are not checked.
- Request bodies must be `Content-Type: application/json`, else `400`. That forces a CORS preflight for web pages.
- Bun closes connections after 10 quiet seconds by default. Turn that off for streams with `server.timeout(req, 0)`, and send an SSE comment every 5 seconds.
- Errors: `{ "error": { "code": "not_found", "message": "…" } }`. The app translates by `code`: `bad_request` 400, `unauthorized` 401, `forbidden` 403 (admin routes, and cookie requests that don't prove the same origin), `not_found` 404, `user_has_memories` 409, `reply_running` 409, `too_many_attempts` 429. In the chat stream: `llm_unavailable` (model server down or failing) and `llm_timeout` (no first chunk within 120 s, or 30 s between chunks). Other people's data returns `404`, not `403`.

## HTTP

| Method and path | Purpose |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` or `503`. Details of each component need a token |
| `POST /api/pair` | `{ code, deviceName, platform?, cookie? }` → `{ token, user }`. With `cookie: true` the token goes only into the `lumi_token` cookie and the body is `{ user }`; that needs a matching `Origin` (else `403`, before the code is checked). At most 10 failed attempts a minute for the whole server, then `429`: ten wrong codes block pairing for everyone for that minute. With 49-bit codes that expire this is a brake, not the protection |
| `GET, PATCH /api/me` | Own profile |
| `GET /api/devices`, `DELETE /api/devices/:id` | Own devices |
| `GET, POST /api/users`, `DELETE /api/users/:id`, `POST /api/users/:id/pairing-codes` | Admin only. Pairing codes give `{ code, expiresAt, url }` with `url` = `lumi://pair?server=…&code=…`. Deleting yourself is `400`, a user who still has memories `409 user_has_memories` |
| `GET /api/users/:id/devices`, `DELETE /api/users/:id/devices/:deviceId` | Admin only, such as for a lost phone |
| `GET, POST /api/conversations`, `DELETE /api/conversations/:id` | Own conversations, newest first: `{ id, title, updatedAt }`. `POST` takes `{ title? }` and returns `201`. Deleting cancels the conversation's running replies without storing them |
| `GET /api/conversations/:id/messages?before=&limit=` | User and assistant messages with `id < before`, the newest `limit` (default 50, at most 200), oldest first: `{ id, role, modality, content, interrupted, createdAt }`. Later each message also lists the memories saved from it, including by the extractor |
| `GET /api/search?q=` | Search own conversations and visible memories |
| `POST /api/chat` | Send a message, get an SSE stream |
| `POST /api/responses/:id/cancel` | Stop a reply, `204`. Only its owner, else `404` |
| `POST /api/confirmations/:id` | `{ approve: boolean }` for a pending tool call |
| `GET /api/memories?scope=&tag=&q=` | `tag` can be repeated |
| `POST /api/memories`, `PATCH, DELETE /api/memories/:id` | Edit memories |
| `GET /api/memories/tags?scope=` | Tags with counts |
| `GET, POST /api/lists`, `PATCH, DELETE /api/lists/:id` | M3 |
| `GET, POST /api/reminders`, `PATCH, DELETE /api/reminders/:id` | M3 |
| `GET, POST /api/routines`, `PATCH, DELETE /api/routines/:id` | M4. See [routines.md](routines.md) |
| `GET /api/routines/:id/runs`, `POST /api/routines/:id/run` | Recent runs, and run now. M4 |
| `PUT /api/devices/current/push` | APNs token and environment, push-to-start token, encryption key. M3 |
| `PUT, DELETE /api/live-activities/:id` | Update token of one activity, or report that it ended. M3 |

## Chat stream

`POST /api/chat` with `{ conversationId?, clientMessageId, text, thinking? }` returns `text/event-stream`:

| Event | Data |
|---|---|
| `start` | `{ conversationId, userMessageId, responseId }` |
| `delta` | `{ text }` |
| `tool` | `{ id, name, status, summary? }` |
| `confirm` | `{ confirmationId, tool, summary }`. The stream stays open until the user answers or it times out |
| `memory` | `{ memory, action, suggestFamily }`. With `suggestFamily`, the app offers to share it |
| `sources` | `{ items: [{ title, url }] }` |
| `done` | `{ messageId, finishReason }` |
| `error` | `{ code, message }` |

- A new conversation is created without `conversationId`, titled with the first 60 characters of the text. `text` has at most 100,000 characters. Someone else's `conversationId` is `404`. `thinking` defaults to `false`.
- Closing the connection does **not** cancel: the server finishes and saves the reply, so locking the phone doesn't lose it. A revoked device's stream closes at once; the reply is still saved.
- Repeating a request with the same `clientMessageId` never stores the message twice. While its reply runs, the stream attaches: `start`, one `delta` with the text so far, then live events. A saved reply is replayed as `start`, one `delta` with the whole text, `done`; the replay's `finishReason` only tells `cancelled` and `stop` apart. After a failed attempt the reply is generated again if the message is still the newest in its conversation. Otherwise the answer is `start` with `responseId: null`, then `done` `{ messageId: null, finishReason: "none" }`, and no reply is generated.
- One reply per conversation at a time: a new message while a reply runs in that conversation is `409 reply_running`, and nothing is stored.
- Cancel stores the text so far with `interrupted: true` (nothing if there is none yet) and ends the stream with `done` `{ messageId, finishReason: "cancelled" }`; `messageId` is `null` when nothing was stored.
- On `error` the user message stays and no reply is stored. Retry with the same `clientMessageId`.
- A pending confirmation is declined after 2 minutes.

## Voice socket

`WS /api/voice?conversationId=`. Binary frames are audio, text frames are JSON with a `type`.

**Audio:** mono PCM, 16-bit, little-endian.
- Device → server: 16 kHz, frames of 20–40 ms, no header.
- Server → device: rate from `ready.outputSampleRate`, 24 kHz with Pocket TTS. Each frame starts with a 4-byte unsigned little-endian response number, so late audio from a cancelled reply can be dropped.

| Device → server | Data |
|---|---|
| `mute` | `{ muted }` |
| `playback` | `{ response, playedMs, finished }`. Sent at the end and after a cancel |
| `confirm` | `{ confirmationId, approve }`. A spoken yes or no works too |
| `end` | Close normally |

| Server → device | Data |
|---|---|
| `ready` | `{ conversationId, outputSampleRate }` |
| `state` | `{ state: "listening" \| "thinking" \| "speaking" \| "confirming" }` |
| `transcript` | `{ text, final, lang? }` from the user |
| `response.start`, `response.text`, `response.end` | `{ response, text? }` |
| `speech.cancel` | `{ response }`. Drop buffered audio now |
| `tool`, `confirm`, `memory`, `sources` | As in chat |
| `error` | `{ code, message, fatal }` |

One voice session per user. A new one closes the old one.

## Voice worker socket

Local only, one socket per voice session, between server and worker. Same audio format.

| Server → worker | Worker → server |
|---|---|
| `start { lang? }` | `ready { outputSampleRate }` |
| binary microphone audio | `speech.started`, `speech.stopped` |
| `speak { response, segment, text, lang }`, one sentence each | `transcript { text, final, lang }` |
| `speak.end { response }` | binary speech audio, `segment.done { response, segment, durationMs }`, `speak.done { response }` |
| `cancel { response }` | `error { message }` |

`transcript` with `final: true` means Smart Turn decided the user is finished.
