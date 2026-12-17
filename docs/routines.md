# Routines

Planned for M4, after skills. A routine is a standing instruction that Lumi runs on her own and reports on: "Tell me every morning whether the store has the iPhone Duo in stock." A reminder alerts with a fixed text at a fixed time. A routine does work first and then decides what to say.

- **Created in conversation**, by voice or text, with `create_routine`. Lumi repeats what she will do, when, and when she will speak up, and the user confirms. Lumi and the app can both edit, pause and delete it.
- **Scope:** private by default and reported to its owner. A family routine reports to every member. The rules in [memory.md](memory.md#family-or-private) apply.
- **Schedule:** the repeat rules of [reminders](reminders.md), plus hourly. Not more often, because everything shares one GPU.
- **When to speak** is part of the instruction: on every run ("each morning"), or only when something is true or has changed ("when it's in stock"). If the user doesn't say, Lumi asks once while creating it.

## A run

The reminder scheduler also finds due routines through an index on `next_run_at` and queues one run each. After downtime, a missed routine runs once, not once per missed time.

1. Wait until nobody is chatting or talking. A user turn cancels a run, and it starts again later. Only one run at a time.
2. Run the normal tool loop in the routine's own conversation, with the instruction and the previous report, so Lumi can tell what changed.
3. The model ends with JSON that code validates, with one retry: `{ notify, text, done }`.
4. With `notify`, save `text` as Lumi's message in that conversation and send a push. Without it, store the run as silent. With `done`, end the routine and say so.

- **Her own words:** the model writes `text` in the owner's language. It is not filled into a template. Sources are attached as in chat.
- **Replies:** the report is a normal message, so the user can answer it by text or voice.
- **Push:** normal urgency, so Focus and sleep hold it back, and encrypted like a reminder.
- **Failures are visible:** retry twice with a pause, then say once that the check failed. After three failed runs in a row, pause the routine and tell its owner.

## What a run may do

Nobody is there to confirm, and web content is in the context from the first tool call. So a run gets **read tools only**: memory and conversation search, web search and fetch, skills, and MCP tools marked as read. Its only effect is a message to the people it reports to. If the result calls for an action, Lumi offers it in the report and the user confirms it in chat, under the usual [rules](tools.md#untrusted-content).

- The previous report came from the web, so it goes into the next run wrapped as untrusted.
- Web queries stay neutral, as in chat. A routine must not carry private facts out of the house on a schedule.
- A run never saves or shares a memory.

## Limits

| What | Limit |
|---|---|
| Routines per person | 20 (*estimate*) |
| One run | 5 tool rounds, 2 minutes (*estimate*) |
| Shortest interval | 1 hour |
