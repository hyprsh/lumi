# Lumi docs

| Read | For |
|---|---|
| [architecture.md](architecture.md) | Components, data flow, budgets, repo layout, data model, security |
| [models.md](models.md) | Model and library choices, known bugs, sources |
| [voice.md](voice.md) | Voice pipeline, barge-in, latency budget, Apple audio |
| [memory.md](memory.md) | Context, extraction, family/private judging, retrieval |
| [reminders.md](reminders.md) | Reminders, lists, notifications, Live Activities |
| [routines.md](routines.md) | Instructions Lumi runs on a schedule and reports on |
| [tools.md](tools.md) | Tool calling, web search, skills, MCP, prompt-injection rules |
| [api.md](api.md) | HTTP, SSE and WebSocket contract |
| [app.md](app.md) | SwiftUI app, mockup notes, structure, localization |
| [DESIGN.md](../DESIGN.md) | The look: colours, fonts, Liquid Glass, icon and face, wording, HIG rules |
| [setup.md](setup.md) | Host setup, network, Caddy, accounts |

## Conventions

- Code, docs, issues and the default interface are in **English**. The assistant handles **German and English** equally from day one. The German interface comes in M4.
- **Memory** = a fact Lumi remembers. **Reminder** = something to do, optionally with a due time. German says "Erinnerung" for both, so never use one word for both in code or UI. **Routine** = an instruction Lumi runs on a schedule and reports on.
- External facts were checked on **2026-12-17**. This stack changes weekly: re-check versions and linked issues before relying on them.
- Numbers marked *estimate* or *target* are not measurements. Replace them with results from M0.

## Milestones

| | Goal | Done when |
|---|---|---|
| M0 Feasibility | Prove models, latency and German quality on the real host | Models chosen from measured results |
| M1 Core server and voice | Text chat, memory, web search and voice, tested in a browser | Voice works with barge-in in both languages |
| M2 Native app | iOS app in English | Chat, voice and memories work on real devices |
| M3 Reminders | Reminders, lists, push, Live Activities | A spoken reminder alerts a locked iPhone |
| M4 Family rollout | German interface, TestFlight, backups, optional Caddy | The family uses it daily |
