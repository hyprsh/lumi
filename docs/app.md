# Apple app

SwiftUI for iOS 27.0 or later. **The iPhone app comes first.** A macOS app from the same code follows after the family rollout, for macOS 27.3 or later: ActivityKit is native on the Mac from 27.3, so both can share the Live Activity code. Swift 6 concurrency. The project is generated with XcodeGen from `project.yml`.

![Lumi on iPhone, dark: Home, Chats, a chat, Talk, Reminders, a routine, Memories and Profile](assets/mockup-dark.png)

![Lumi on iPhone, light](assets/mockup-light.png)

The mockup sets the look, not the spec. It is drawn in HTML, so where it differs from a system control, the system control wins. All content is invented. Differences:

| Mockup | We build |
|---|---|
| Hand-drawn bars, lists and menus | Standard SwiftUI bars, tabs, lists and menus |
| Talk as a round tinted tab | A standard tab with the prominent role. The system decides its look, see [DESIGN.md](../DESIGN.md#components) |
| List and reminder cards in chat | Chips with undo first. Interactive cards come in M4 |
| Family thread in Chats | From M4 |
| Routines in Reminders and their threads in Chats | From M4 |
| Reminders tab | From M3 |
| Lumi's face in front of the Home briefing | With Home, issue 113 |
| The orb's eyes move on Talk | With Talk, issues 22 and 110 |
| Memories tags capitalised, with an "All" chip | Lower-case as the server stores them; tapping toggles a tag, several can be on |
| A count on Home's Memories row | No count: the API has none without loading every memory |

## Structure

Everything is in reach of one thumb: the tab bar, a text field above it, and swipe back.

The tab bar has four tabs: **Home**, **Chats**, **Reminders** (from M3) and **Talk**. It stays visible on every screen inside a tab. Only pairing and a family call cover it.

A text field sits above the tab bar on every tab except Talk. On an overview it reads "Ask Lumi" and starts a new chat with what was typed. In a thread it is the composer.

**Profile** opens from the account button at the top right of Home, **Memories** from a row on Home. The later macOS app puts the sections in a sidebar and makes Talk a toolbar button.

- **Home:** large title with the date, Lumi's one-line briefing, what's up next with check off, and the row to Memories. Plain list sections, not a widget grid.
- **Chats:** the list of conversations: chats with Lumi, the family thread, and one thread per [routine](routines.md) with its reports. Rows are text, as in Notes: the title, then a line with the time in front of the last message, in sections by date (Today, Yesterday, Previous 7 Days, Previous 30 Days, then a section per month; days are calendar days; the time is a clock time for today and yesterday, the weekday within six days, else the date with a two-digit year; the sections regroup when the list reloads). The family thread stays on top with its members' pictures. Unread threads have a dot. A button starts a new chat; the server creates the conversation with its first message, so an abandoned new chat leaves nothing behind. Swiping deletes, after a confirmation; Delete is also in the chat's More menu, not a button of its own, so it can't be tapped by mistake next to the voice button.
- **Chat:** Lumi's face (28 pt, a picture, hidden from VoiceOver) in front of the title, dropped at the accessibility text sizes; user right in a soft tinted bubble, Lumi left without one, as in Messages. Lumi's text is split into lines in LumiKit without a Markdown library: `- `, `* ` and `1. ` lines become list rows with a hanging indent, `#` lines bold headings, lines between ``` fences monospaced as written, and inline Markdown stays inside each line. A finished line is parsed once, so a token costs only the last line. Only `http` and `https` links without a user name or password open, in the in-app browser, because web pages can steer what Lumi writes. Streaming text, one quiet line for the running tool, sources as links that open in the in-app browser, Stop in place of Send while a reply runs. The list follows a streaming reply only while its end is in view. A chip under the user's message for each memory the turn saved, changed, shared or deleted, with Undo, Edit and Share or Make Private, offered by the same rules as in Memories (never Share for a sensitive memory, Make Private only for its author). Every change from a chip sends `ifUpdatedAt` ([api.md](api.md)), also from a chip loaded with an older chat, whose version comes with the messages, so a memory that changed elsewhere since is left alone and the chat says so. A suggestion to share has Share With Family and Keep Private. Anything a chip puts into the family (Share, Share With Family, and an Undo of a change that made the memory private) first asks the Memories view's question, a sheet, with the text and tags of the memory as the chip last saw it, and sends that version; that Undo is offered only where Share would be, and replaces Share on its chip. A history entry with an action this build does not know shows no chip. A chip loaded with an older chat offers only Edit, because it may be weeks old or the family's; undo and the scope are for the Memories view. A chip from a server that sends no version offers nothing. A confirmation is a card where it came in the answer, headed "Confirm", with the server's summary, an outlined Cancel and an outlined verb ("Save", "Delete Memory" in red), never filled because Send is the view's one filled control; afterwards it says what the server reported ("Saved", "Not done"), or "Answered" when the reply or connection ended before the outcome came. When the `confirm` event's `decline` is `keep_private` (a no saves it for the user alone), the card is headed "Share with the family?" and has Keep Private and Share; that outcome says "Kept private". Any other question, also one without the field, keeps the plain card. The list scrolls an open card fully into view. Sources show under a reply also when the chat is opened again. A reply that still ran when the chat list loaded (`running`, such as after a relaunch) is attached to when the chat opens, unless this chat sent or attached to it already or a newer turn started meanwhile. A reply that ended meanwhile is replayed (it may show twice for a moment, until `done`); `400` (an id the server does not know) and `404` (another or a deleted conversation) load the messages again; after any other failure, and after a send whose connection broke before `start`, the chat attaches again when it is opened again. Before deleting, Lumi shows what will be gone, with Cancel and a delete button that names the thing. A chat the server knows has a More menu (ellipsis) in the bar with Delete Chat, which asks the list's question and deletes the same way as the swipe in Chats (also while a reply runs: the server finishes it, the app stops listening); afterwards the app is back on the list, and a failure stays in the chat with the list's error. The Talk button, Lumi's face, opens Talk with this conversation. VoiceOver hears a reply once, when it ends.
- **Talk:** Lumi listens while this tab is open and the app is in the foreground, and stops when you leave it, so there is no End button; the screen stays awake meanwhile. Orb (Lumi's face, which moves with the microphone's level while listening and the reply's while speaking, still with Reduce Motion), the state as text (VoiceOver announces only connection and session changes, never what Lumi does, which would talk into the open microphone), the live transcript with the memory chips and question cards of the chat, a connection status in plain words, and Mute and Chat buttons on glass. Chat opens the same conversation in Chats; a chat's Talk button opens Talk in its conversation, and coming back starts a new session in the same conversation. It plays the [save sound](voice.md#save-sound) on a `memory` event. Its chips ask before sharing as the chat's do. Before the first Talk a screen inside the tab, with one Continue button, leads to the system's microphone question; when it is refused, Talk says so with a button to Settings. A session that ends by itself (an interruption that does not resume, a failed microphone, a fatal error, the server closing it) says why, with Start Again; after its conversation was deleted the next session starts a new one. As an iPhone app on a Mac, Talk only says that it needs an iPhone for now.
- **Reminders:** `Family | Private` control, what's due today and next, lists, and [routines](routines.md). A list opens with its items and check off. A routine opens with its schedule, recent reports, Run Now and Pause.
- **Memories:** large title, search, and above the list, pinned, the `Family | Private` control and the current scope's tag chips with their counts (all chips that are on must match). Inset grouped list, newest first; a search is best match first. Search runs once typing pauses for 300 ms, or at once on submit. Switching the scope drops the old rows at once, so private rows never show under Family. A row shows the text, its tags and date, a mark for sensitive and "Former member" for an author who was deleted. A tap or a swipe opens the edit sheet (text, scope, up to 5 lower-case tags, Delete); a swipe also deletes, after an alert that quotes the memory. The plus adds a memory in the scope shown. Only the author is offered Private for a family memory, never for a former member's; a private sensitive memory is not offered Share. Anything that puts text into the family (a new family memory, Share in the sheet, a suggestion's Share With Family) first asks in a sheet, scrollable so a long text and its tags can be read in full (an alert cuts them at large text sizes), with the exact text and tags it sends, tags as the server stores them (commas and semicolons become spaces; a "ß" stays as typed, which the server folds to "ss" only for a Swiss user, the same word either way); editing a memory that is already the family's does not ask, because the user types it for them. Keep Private dismisses a suggestion. A write to an existing memory sends `ifUpdatedAt`; a memory changed meanwhile reloads the list and says so. The screen loads each time it appears, so changes from a chat show.
- **Profile:** name, language, voice, notifications, paired devices, server status. Admins also manage users.

## Design

Colours, fonts, Liquid Glass, the icon and face, wording and the Human Interface Guidelines rules are in [DESIGN.md](../DESIGN.md). Check every new screen against it.

## Project

```
apple-app/
  project.yml       XcodeGen; Lumi.xcodeproj, Info.plist and entitlements are generated, not in git
  Lumi/             the SwiftUI app: screens, String Catalogs, assets, the app icon and the brand font
  LumiKit/          Swift package, Foundation and AVFAudio: pairing link, device session, API client, SSE reader, voice socket, audio engine and its silent stand-in, Talk model, Memories model, token store
  LumiTests/        tests that need the app's entitlements, such as the Keychain; run in the simulator
  check-strings.py  the String Catalog matches the strings in the code and uses typographic apostrophes
  build.sh          simulator build; `build.sh testflight` archives, signs and uploads (see Distribution)
  asc.ts            App Store Connect API call with the key, for the workflow's profile download
```

LumiKit holds everything that is not a view. As a package its tests run with `swift test` on a Mac without a simulator, and the later extensions and the macOS app share it.

```sh
./verify apple-app                       # XcodeGen, swift format lint, LumiKit tests, app tests on a new simulator, catalog check
cd apple-app && xcodegen generate && open Lumi.xcodeproj   # run in the simulator from Xcode
cd apple-app && APPLE_TEAM_ID=<team> xcodegen generate     # for a phone; the team ID stays out of git
```

`./verify apple-app` needs macOS with Xcode and XcodeGen, so it is not part of `./verify`; the `App` workflow runs it on the `xcode-27` runner. It creates its own simulator and deletes it, and signs ad hoc without a team, because the Keychain needs the entitlements. Xcode adds new strings to the catalog only when it builds in the IDE, so after adding a string from the command line, add it to `Lumi/Localizable.xcstrings`.

- **Pairing:** **Scan QR Code** uses VisionKit's `DataScannerViewController` and asks for the camera when it opens, only on devices that can scan. **Enter Code Manually** takes the address (`https://` is added when missing) and the code (case, spaces and dashes don't matter). A `lumi://pair` link opened on the welcome screen pairs too; on a paired device it says to unpair first. `DeviceSession` runs one pairing at a time: further links, scans and taps are ignored while one runs, and a result after Cancel or unpairing is dropped.
- **Plain `http`** only inside the home network: loopback, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, Tailscale's `100.64/10`, `::1`, `fe80::/10`, `fc00::/7`, `.local` names and names without a dot. An address in any numeric spelling (`134744072`, `0x7f.0.0.1`) is judged by the address it means, an IPv6 address without its zone. App Transport Security would let any IP address through unencrypted. A redirect is never followed, so a code or token cannot be passed on to another server.
- **The address is not editable.** The token belongs to one server, so it is never sent to another one; a moved server means unpairing and pairing again.
- **Unpairing** removes the token from this device only. The server keeps the device until an admin removes it.
- A `401` on a request that carried the token means it was revoked: the app unpairs and says so, unless the device was paired again meanwhile. `GET /api/health` and `POST /api/pair` never carry the token. A voice socket that ends `.unauthorized` is handed to the session by the Talk model (`DeviceSession.refused`).
- **Voice socket:** a transport failure reconnects with backoff. A refused upgrade (any HTTP answer but the switch) and a close from the server end the socket, because the server closes on purpose: `1000` replaced by another session or ended, `1008` revoked (the app treats it like a `401`), `1011` voice worker unavailable or conversation gone.
- **Audio engine:** `AudioEngine` (iOS and macOS) runs microphone and speech in one `AVAudioEngine` with voice processing ([voice.md](voice.md#apple-audio)). It gives timing and frames; `TalkModel` talks to the socket.
  - `start(outputSampleRate:)` after the socket's `ready`, with its rate, which the server fixes for the session. It asks for the microphone the first time and throws `microphoneDenied` when it is refused; a `stop()` while it waits wins. Each start makes new `frames` and `events` streams, and forgets the responses of the last socket session (`forgetResponses()` does it for a new socket without a new start, and silences what is queued).
  - `play` takes the socket's audio frames. After `response.end` `TalkModel` polls `finishedPlayback(response:)` every 50 ms: it returns the milliseconds heard once, when all audio of the response has played, for `playback { finished: true }`. `dropPlayback(response:)` on `speech.cancel` unschedules what is queued (audio already in the output buffer still plays out) and returns the milliseconds heard, once. A response reports once, by one of the two. Leaving Talk and a dropped connection send no report. The server takes either report while an interruption it announced with `speech.cancel` is pending, and a finished report for the turn that just ended; it ignores both for a turn it has stored for good.
  - Every start of the hardware (a route change such as AirPods, a configuration change, a media services reset, a resume) builds a new engine and player; at most one save sound asked for meanwhile waits and plays when it runs again (the newest). A reply goes on after a restart where it was heard, after a short gap; at most the output latency is heard twice. Audio that comes meanwhile waits behind it. `events` says `restarted`.
  - `playSound` mixes the save sound over the speech on a second player node. `events` also says `interrupted`, `resumed` and `stopped` (an interruption ended without resuming, a restart failed, the microphone failed). A stop for good ends `frames` and deactivates the session by itself. If a response was playing, `playbackDropped` comes first with what was heard. A report without the server's own `speech.cancel` is ignored (see above), so Talk ends the voice session then (`end`); the server stores the reply as interrupted, as far as its audio was sent completely (api.md). Caveat: if the server already ended the turn by its own clock (audio length plus 1 s), it has stored the whole reply as heard.
  - The decisions sit in plain types with tests: `FrameSlicer`, `CaptureConverter`, `PlaybackQueue`, `PlayerClock` and `AudioEngineMachine`.
  - In the simulator the app uses `SilentAudioEngine` instead: no audio session, no microphone, no frames, playback by the clock with the same accounting (see [voice.md](voice.md#apple-audio)). A debug build launched with `-talkDemo <state>` shows each Talk state against a scripted socket, for screenshots (`TalkDemo.swift`); the chat a Talk session continues is shown with a real server. Likewise `-memoriesDemo <scenario>` shows Memories and `-chatDemo history|share|long|longTitle` a chat against a stand-in server in the app (`MemoriesDemo.swift`, `ChatDemo.swift`); `-talkDemo share` and `-chatDemo share` open a chip's question.

## Networking

- `URLSession` for HTTP and SSE (`bytes(for:)`), `URLSessionWebSocketTask` for voice.
- The base URL comes from pairing and cannot be edited (see Project).
- The device token and the base URL are one Keychain item, available after first unlock, never restored to another device, and shared with the notification extension through the access group `<team>.sh.hypr.lumi.shared`.
- No offline reading for now. Decide after M2.
- **Chat stream:** the app keeps one `ConversationModel` per chat for the session (`ConversationModels`), so a chat left while its reply runs shows the same reply and open question when it is opened again; deleting the chat or unpairing stops it. Opening a chat again attaches to a running reply and, when no turn runs, loads the newest page, which replaces the whole list, older pages loaded since included, when it differs from what is shown (messages, text, sources, or a chip's memory and version, such as a memory made private by its author); a page that agrees keeps this session's chips and questions. What only the live session had (Undo on a chip, answered question cards, a reply shown as one bubble although the server stored it as two messages around a tool call) is then as after a restart. Opened again while its own turn runs, the chat loads the newest page once the turn has ended; of two overlapping loads, the newer one wins. The model applies the events of `POST /api/chat` in order; unknown events and memory actions are skipped, so a newer server does not break the app. A stream that ends without `done` keeps what came and offers Show Answer, and the app attaches again to a running or lost reply when it comes back to the foreground (a failed one waits for Try Again): both repeat the `clientMessageId`, which the server answers by attaching or replaying. A send that fails before `start` puts the text back into the field and keeps its `clientMessageId` for the same text, because the server may have stored it. Messages load 50 at a time, older pages when the top is reached.
- **The server has it, the app still has to adopt it** ([api.md](api.md)):
  - `changedSince` on each memory of the messages route: if history chips get Undo, only while `changedSince` is false.
  - `decline` on `confirm`: the no button says "Keep Private" for `keep_private`.
  - Answered questions stay live-only: a chat opened again shows what they did as memory chips, not the card.
- Reconnect with backoff. If the server can't be reached, say so and mention Tailscale.

## Localization

Every visible string is in a String Catalog from the first commit, in English. German follows in M4.

| English | German |
|---|---|
| Memories | Gedächtnis |
| Reminders | Erinnerungen |
| Family / Private | Familie / Privat |
| Mute / Chat | Stumm / Chat |

German is informal ("du"). Interface language and conversation language are independent.

## Distribution

The `TestFlight` workflow (`.github/workflows/testflight.yml`) builds and uploads to TestFlight for internal testing, copied from [`hyprsh/slk`](https://github.com/hyprsh/slk/blob/main/.github/workflows/ios-testflight.yml):

```sh
gh workflow run testflight.yml        # manual start; it also runs on the 1st of every second month
gh run watch                          # the log ends with "uploaded build <number>"
```

- It runs every two months because TestFlight builds expire after 90 days.
- The GitHub-hosted `xcode-27` runner. Free, because this repo is public.
- It writes the App Store Connect key, puts the distribution certificate in a temporary keychain with a random password, downloads the profile `Lumi App Store` with `asc.ts`, and runs `apple-app/build.sh testflight`. A last step deletes the keychain, the key and the profile even when the job fails.
- The build number is the UTC time (`YYYYMMDDHHMM`); `MARKETING_VERSION` in `project.yml` is the version.
- The build appears in App Store Connect under the app's TestFlight tab after Apple has processed it, usually within minutes. It is for internal testing only. The owner adds internal testers there; they install it with the TestFlight app.
- **Manual signing.** An App Manager key cannot use Apple's cloud signing, so each target needs its own App Store profile: app, widgets and notification service. Create profiles after enabling push and the shared Keychain group, or they lack those capabilities. A new target gets its profile name in `LUMI_PROFILE` in `project.yml` and in the export options of `build.sh`, and the workflow downloads it too.
- The later macOS app needs its own archive and its own profiles.

Required repository secrets are in [setup.md](setup.md#accounts-and-secrets).
