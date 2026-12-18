# Voice

## Pipeline

```
mic → echo cancellation (device) → WebSocket → server → voice worker: VAD → Smart Turn: finished? → STT
speaker ← WebSocket ← server ← TTS ← sentence splitter ← LLM stream ←────────────────────────────────┘
```

1. The device streams 16 kHz mono PCM all the time, including while Lumi speaks.
2. Silero VAD detects speech. Keep about 300 ms of audio from before detection so the first sound isn't cut off.
3. After about 200 ms of silence, Smart Turn decides if the user is finished. If not, the turn ends after about 600 ms of silence, and any utterance ends at 30 s. Speech before that continues the same utterance.
4. STT runs once on the whole utterance and sends the final transcript. No partial transcripts: Parakeet needs about 60 ms for a whole utterance, so streaming buys nothing. The numbers behind the choice are in [models.md](models.md#speech-to-text).
5. The server retrieves memories and calls the LLM with thinking off.
6. Each finished sentence goes to TTS at once; a short one waits for the next (see the splitter below). Audio is streamed, not collected.

## States

`listening` → `thinking` → `speaking` → `listening`, plus `confirming` while Lumi waits for a yes or no

| Event | Result |
|---|---|
| A final transcript with letters, in `listening` | `listening` → `thinking`. Other transcripts start no turn |
| First audio frame of the reply sent | `thinking` → `speaking` |
| The device reports playback finished (or audio length + 1 s passed), or nothing was spoken | `speaking` → `listening` |
| User speaks during `thinking` or `speaking` | Cancel, go to `listening` |
| A tool needs confirmation | Lumi asks out loud, then `confirming`. With web content in the context a private save asks too, unlike text chat, since a speaking user may not be looking at the screen |
| User speaks during `confirming` | Code reads the transcript as yes, no, cancel or something else. Something else declines and becomes a new request |

The model never decides whether the user said yes.

A spoken turn is a chat turn (`chat.ts`): same conversation, prompt, memory and tools, thinking off. Each sentence of the reply is prepared for speech and sent to the worker as soon as the splitter has it; sentences with nothing to say are skipped. The server warms the prompt cache when the session opens.

The model knows when it is heard: the system prompt has one fixed sentence about it, and the context block of a spoken message has a second line, `Spoken through speech recognition`. It then answers in a few short sentences without lists, Markdown or links, and asks back when the words make no sense.

If the user keeps talking before Lumi's first audio, the turn ended too early. Cancel it, store no answer, and add the next transcript to the **same** user message (one space between), unless another message came in meanwhile or more than 10 s passed: then it is a new message. Writes that already finished stay in the history as tool results, so running the turn again does not save a memory twice.

**Spoken confirmation:** the question is built in code from the tool call, in the profile language, with the memory text (`question` next to each tool in `tools.ts`), such as „Soll ich für die Familie speichern: Der Schornsteinfeger kommt am Montag?“; the opening points forward, so the pause at the colon does not sound like a second question. A question about text the family will get (a family save, a share, a change of a family memory: the new text) also names every tag it will have, after the text, so a spoken yes shares only what the spoken question contains: „Soll ich für die Familie speichern: Der Ersatzschlüssel liegt beim Nachbarn, mit den Schlagwörtern haus und schlüssel?“ / "Should I share this with the family: Mila gets a bike, with the tag surprise?". A change keeps the memory's tags and says so: „Soll ich das ändern zu: Der Müll kommt mittwochs, weiterhin mit den Schlagwörtern haus und müll?“ / "…, still with the tags home and bins?". Tags are not cut. When speech would leave out a letter, a digit or an emoji of the text or a tag (a link or a link's target, an e-mail address, an emoji; `speechDrops` in `speech-text.ts` compares what goes into the removal step of `prepareForSpeech` with what comes out), or a tag has no letter or digit, Lumi says „Bitte bestätige das auf dem Bildschirm.“ / "Please confirm that on the screen." instead and stays in `confirming`: only a tap approves. Marks such as list dashes, emphasis stars and table bars are not content, so „Kontostand\n- 500 Franken“ is still spoken, as „Kontostand. fünfhundert Franken“; rewrites such as numbers as words are heard. To such a question a spoken no or cancel counts from the moment it is on the screen and declines as below; a spoken yes never counts and gets the same sentence again; anything else declines and becomes the next turn. A transcript is an answer only if its utterance started (`speech.started`) after the question's first audio frame was sent to the device: the socket accepted it (a frame it dropped does not count), which does not mean it was played. So whoever says yes before the question ends accepts what was not yet said, tags included ([#139](https://github.com/hyprsh/lumi/issues/139) asks whether that should stay). One answer answers one question. An answer is read by `yesOrNo`: yes approves; no declines and the fixed closing sentence is spoken; cancel words and orders not to do it ("Abbrechen", "Stopp", "Vergiss es", "Lass das", "Nicht", "Cancel", "Never mind", "Don't") also decline, with the same sentence, but mean "do nothing". For a family save, a plain no ("Nein", "Nicht für die Familie", "Nur für mich", "Lieber nicht") saves it privately and the sentence says so, unless the question was also asked because of web content in the context: then a no saves nothing, as a cancel always does (see [memory.md](memory.md#family-or-private)). Anything else, and any transcript that is not an answer, declines without speaking it (nor storing it) and becomes the next turn. A `confirm` from the device works too. Speech that starts after the question's audio began stops that audio but not the question: the answer counts. An utterance that began earlier is never an answer: the question is declined silently and the words become the next turn (known limit: an early "Ja" loses the save without a spoken notice).

**Slow tools:** when the turn's first `web_search` or `web_fetch` starts and nothing was spoken yet, a timer of `WAIT_SENTENCE_MS` (2.5 s) runs; when it fires, Lumi says „Ich schaue kurz nach.“ or "Let me check." once, in the language of the words the user just said (`sentenceLanguage` on the transcript, the profile language when unclear; the recogniser reports none). The first text of the reply, a question or the end of the turn (also by an interruption or closing the session) cancels the timer; the sentence is not stored. Why: a filler helped at 4 s and gave nothing at 1.5 s (arXiv 2507.22352), and the owner found the immediate sentence too early (issue #85); the value is settled by ear.

## Barge-in

1. The worker reports `speech.sustained` once an utterance holds 160 ms of speech (`SUSTAINED`, 5 chunks of 32 ms; 7 chunks missed the 300 ms budget). `speech.started` after 64 ms does not interrupt, so a cough does not stop Lumi.
2. In `thinking` or `speaking` the server sends `speech.cancel` to the device and `cancel` to the worker, aborts the LLM request, and goes to `listening`. In `confirming` only the question's audio stops.
3. The device drops its playback buffer immediately and reports how much audio of that response it played.
4. The server stores what the user heard, see below.

Every reply has its own response number. Audio and `response.*` events of a cancelled reply are dropped at every hop, in whatever order they arrive.

Ignoring short agreement such as "mhm" or "ja" is a later improvement: today a transcript without `speech.sustained` is ignored while Lumi thinks or speaks, and while a turn waits after "something else".

## What is stored

Only what the user heard, so the model does not believe it said the rest. The worker reports each sentence's length (`segment.done.durationMs`) and the device answers a cancel with `playback { playedMs }`. A "sentence" here is a piece to speak, so a short sentence joined to the next one is kept whole or dropped whole. The interrupted answer keeps the sentences that had started playing by `playedMs`, and only those of which at least one audio frame reached the device; without a report within 500 ms, the sentences whose audio had been sent completely. It is stored with `interrupted: true`, also when the model had already finished it. Text of earlier tool rounds that is already stored stays as it is. Closing the session mid-reply stores the same way, without waiting for the device.

- A transcript that comes after a cancel waits for the device's report or the 500 ms deadline, so the interrupted answer is stored first. Several transcripts in that time become one turn, joined with a space.
- A finished answer that is still playing keeps the conversation busy: a typed message is `reply_running` until playback finished or the interruption is stored.
- Without the final `playback { finished }`, a turn ends 1 s after the estimated end of playback: each forwarded frame plays after the previous one, or at once after a gap (such as a question waiting for its answer).

## Latency

Target: **under 1.2 s** at the median and under 2 s at p95, from the end of speech to first audio on the device.

Measured on the host on 2026-12-18 with a throwaway script (clip → Silero VAD → Smart Turn → STT → LLM → sentence splitter → Pocket TTS), 30 German and 30 English turns per run, clips fed at real-time pace. Milliseconds after the end of speech, median / p95:

| Step | Warm cache, Parakeet | Warm cache, Nemotron streaming | Cold cache | A second user chats | `german_24l` |
|---|---|---|---|---|---|
| VAD reports the pause (200 ms of silence) | 267 / 307 | 268 / 335 | 265 / 303 | 267 / 307 | 269 / 309 |
| Turn ended (Smart Turn, or 600 ms of silence) | 282 / 447 | 282 / 447 | 277 / 450 | 274 / 442 | 294 / 445 |
| Final text | 341 / 498 | 337 / 492 | 340 / 503 | 335 / 501 | 342 / 503 |
| LLM first token | 468 / 625 | 475 / 584 | 841 / 1115 | 469 / 635 | 468 / 636 |
| First sentence complete | 697 / 945 | 702 / 864 | 1092 / 1353 | 734 / 1014 | 701 / 851 |
| **First audio** | **725 / 987** | **725 / 904** | **1121 / 1389** | **770 / 1052** | **790 / 970** |
| Turns under 1.2 s | 58 of 60 | 58 of 60 | 40 of 60 | 58 of 60 | 30 of 30 |

Every turn was under 2 s. Not in these numbers: network, the playback buffer (60–100 ms estimated), memory retrieval (about 20 ms) and a real microphone. The clips are TTS voices with clean silence, so VAD and Smart Turn look better than they will be.

**Decision: go**, with three rules that follow from the numbers:

- **The prompt cache must be warm.** A cold cache adds about 400 ms and leaves only two thirds of the turns under 1.2 s. Warm it when a voice session starts.
- **Waiting for the pause is the largest step** (267 of 725 ms). The 600 ms fallback, when Smart Turn says "not finished", makes the p95. Tune both with real voices: Smart Turn used the fallback in 4 of 60 turns and ended one sentence inside a pause.
- **Streaming STT buys nothing:** Parakeet on the whole utterance takes about 60 ms, and Nemotron streaming was not faster.

The larger risk is recognition, not speed. On the German TTS clips Parakeet turned "Ja." into "Yeah." and "Danke." into "Doug K", and broke English words inside German sentences ("Update", "Machine Learning"). In a third of the German turns the LLM then answered in English, mostly "I didn't catch that". Recordings of the family's real voices are needed before this is judged, see [models.md](models.md#speech-to-text).

**Whole sessions** through `/api/voice`, measured on the host on 2026-12-18 with a throwaway script: TTS clips of invented questions (worker voice, resampled to 16 kHz) streamed as a device would, in real time, 22 German and 22 English turns, warm cache. From the end of the clip to the first audio frame at the device: German median 611 ms, p95 758 ms; English 594 / 731 ms; all 44 turns under 1.2 s (worst 869 ms).

Barge-in with `SUSTAINED = 5`, from the first sample of speech to `speech.cancel` at the device, 10 tries each while Lumi spoke (median / p95 / worst): „Warte mal bitte kurz.“ 145 / 163 / 163 ms, "Wait a second please." 143 / 163 / 163 ms, all under the 300 ms budget. „Stopp, das reicht.“ 399 / 879 / 879 ms, none under 300 ms: „Stopp“ alone holds fewer than 5 speech chunks, so the cancel waits for „das reicht“, and in 4 of 10 tries for its end. On 2026-12-18 the owner accepted that a short word followed by a pause („Stopp, das reicht.“) takes about 400 ms or more for now; the 300 ms budget is measured on continuous speech. The server's own part is one synchronous step. No audio frame or `response.*` event of a cancelled reply reached the device; the stored answers held only the sentences that had started playing.

Spoken confirmations (save for the family, yes and no, both languages) were read correctly 4 of 4 times.

The server logs one line per voice turn, in milliseconds after the transcript arrived: reply started, first token, first sentence sent to the worker, first audio forwarded, end; how it ended (`finished`, `cancelled`, `dropped`, `declined`, `closed`); and prompt and cached tokens of the first model call. The worker logs the steps before the transcript. Never text or audio.

## German and English

- Parakeet recognises German and English without being told, but does not report which one it heard. The worker copies the session's `lang` from `start` into each transcript. Use it as a hint, not a switch: the LLM answers in the language of the user's message.
- TTS language is chosen per sentence. English words inside a German sentence stay with the German voice.
- Use voices that sound like the same person in both languages.
- Prepare text for speech (`speech-text.ts`): no Markdown, emoji, URLs or e-mail addresses. Write out times, dates, units, currency and abbreviations per language, such as "7:30 Uhr" → "7 Uhr 30" or "z. B." → "zum Beispiel". Then every number becomes words in the sentence's language: cardinals, decimals, years, ordinals and dates, times, list numbers ("1. Milch" → "Eins: Milch."), ranges, fractions, powers and digits inside names ("A vier"); phone numbers and other digit strings are read digit by digit in groups. No digit of any script reaches the voice, sub- and superscript digits included; other number characters such as ① or Ⅻ are left as they are. The stored text keeps its digits. Known limit: one sentence cannot tell an ordinal at its start from a list number, so "2. Advent ist am Sonntag." is read as "Zwei: Advent …". Reason: the German speech model cannot read digits (measured 2026-12-18, issue #68).
- **Swiss Standard German** (locale `de-CH`, see [api.md](api.md#http)): the voice gets the text with ss, also the number words ("dreissig"). Measured 2026-12-18 through `eve`, `mary` and `jane` and back through the recogniser: of twelve words written with ß and with ss, eleven were heard as the same word (the twelfth, "Masse", is a word of its own), but "Grüsse" at the start of a sentence was heard as "Größe" in 12 of 12 against 3 of 12 with ß. Accepted: ß cannot be put back from ss. Amounts in francs are read as francs: `CHF 12.90`, `12.90 CHF`, `Fr. 12.90`, `12,90 CHF`, `sFr. 3.50`, `12.90 Franken` → „zwölf Franken neunzig“; `Fr. 5.–`, `5.– Fr.` → „fünf Franken“; `50 Rp.`, `0.50 CHF` → „fünfzig Rappen“; in English "twelve francs ninety", "fifty rappen". With a franc sign the point is the decimal mark. A trailing `Fr.` or `Rp.` keeps its period before a capital, so the next sentence gets its pause; `Fr.` before a date („Am Fr. 12.12.“) is Friday, not francs. Thousands with an apostrophe or a right single quote (`1'250`, `1’250`, `12'345.50`) are one number, the point after them a decimal mark. Every other number follows the German rules, which already read the Swiss `3.5 km` as „drei Komma fünf“; only `2.500` is still thousands, as in Germany, although Swiss text would mean 2.5. Other locales are read exactly as before.
- The sentence splitter ends a sentence at `.` `!` `?` `…` followed by whitespace, once the next character has arrived and is not a lower-case letter, and at a line break. A lower-case word goes on with the sentence. It does not end a sentence after an abbreviation or initial ("z. B.", "Dr.", "J. R. R."), a number with a period that is an ordinal or date ("am 3. Mai", "der 2. Stock", "12. Juni") or a list number at the start, nor inside "3.5", "7.30 Uhr" or "example.org". A sentence over 300 characters is cut at its last comma, semicolon or colon, else at a space. A sentence of fewer than 4 spoken words (an emoji or a list dash is none) is not spoken alone: it waits and is spoken together with what follows, until the piece has 4 words, a cut at the length limit, or the reply ends (the piece keeps the model's own text, including the gaps). Inside a piece, a line break after a line without a closing mark is spoken as a period. Reason: alone, the voice says "Hi!" at a median pitch of 294 Hz against 165 to 185 Hz for a statement and two to three times louder, and the owner heard a greeting and a question made separately as robotic, made in one piece as best (issue #74). Cost: after a short first sentence the first audio waits for the end of the next one. A piece has one language (`sentenceLanguage` runs on the whole piece), so a short English word before a German sentence is spoken with the German voice.
- Yes or no in `confirming` is read by `yesOrNo`: the whole answer, at most 8 words and no question mark, must be yes phrases, no phrases or cancel phrases (plus polite words such as "bitte", "danke" or "please", and "mach" next to a yes), not both and no other word. "Bitte." and "Mach." alone are not answers. It accepts both languages whatever the profile language, because the recogniser turns "Ja." into "Yeah." sometimes.
- The language of each sentence is guessed from common words and umlauts (`sentenceLanguage`), with the session's `lang` as the tie-break and for very short sentences.

## Save sound

A device plays a short sound as soon as a `memory` event arrives during a voice session, also while muted, mixed over Lumi's speech without stopping it and outside the playback reports: two rising tones for `saved`, `updated` and `shared`, two falling tones for `deleted`, about 150 ms, quiet and faded so it never clicks. Reason (issue #62): the model can say "noted" without calling the tool ([tools.md](tools.md)), and the event exists only after a real write, so a listener who never looks at the screen can hear whether something was saved. Text chat has no sound; the chip is enough.

## Apple audio

- Use `AVAudioEngine` with session category `.playAndRecord`, mode `.voiceChat`, **and** `setVoiceProcessingEnabled(true)` on the input node. [The mode alone does not enable echo cancellation](https://developer.apple.com/documentation/avfaudio/avaudiosession/mode-swift.struct/voicechat).
- Play Lumi's voice through the **same engine**, or the canceller has no reference signal.
- macOS has no `AVAudioSession`. Voice processing on the engine still applies.
- Enable voice processing before reading formats. It can change the input channel count ([report](https://developer.apple.com/forums/thread/771530)). Convert to 16 kHz mono with `AVAudioConverter`.
- Echo cancellation needs a moment to adapt ([report](https://developer.apple.com/forums/thread/829784)). A stricter barge-in during the first second of playback would need a socket message from the device and is not built; it becomes a server issue if echo shows on a real iPhone.
- Different input and output devices on macOS can fail with voice processing ([report](https://developer.apple.com/forums/thread/810129)).
- AirPods use the Bluetooth hands-free profile in this mode. The newer high-quality recording option only works in `.default` mode and is [not available in the EU](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/bluetoothhighqualityrecording).
- Handle interruptions such as calls, route changes and reconnects.

The engine is `AudioEngine` in LumiKit ([app.md](app.md#project)). It sends 20 ms frames like the browser page, plays each chunk at the server's rate through a player node (the mixer converts) after an 80 ms buffer when nothing is queued, and counts what was heard on the player's sample clock minus the output's `presentationLatency`. Between render reads the player's time runs on with the host clock from the last read (or from the player's start); once the player is found not rendering, it stands still at the earliest time that was noticed (the stop notification or the first call that found it), never running on to now, and a restart goes on from there. It handles the system's notifications off the posting thread, on the main actor: `AVAudioEngine.h` warns that stopping or starting the engine inside its configuration-change notification can deadlock.

Found on 2026-12-18 (macOS 27.2, Xcode 27.3, no iPhone yet):

- **The app never creates `AudioEngine` in the simulator or as an iPhone app on a Mac**, and no test reaches the hardware: `AudioEngineTests` call `start()` only with a refused or pending permission. The app uses the silent stand-in `SilentAudioEngine` there, and on a Mac Talk says that it needs an iPhone for now. Reason below.
- **Never start voice processing in the iOS simulator on a Mac whose microphone and speakers are separate devices.** Here it deadlocked in CoreAudio, the app aborted after 9 s, and afterwards every program on the Mac hung when it opened the microphone, until `coreaudiod` was restarted (`sudo killall coreaudiod`). Possibly the engine's restart inside a synchronously delivered notification played a part (since fixed); not confirmed. Check voice processing on a phone.
- **On a Mac, voice processing turns the input from 1 channel to 10** (48 kHz, Float32). The engine keeps the first, which should carry the processed voice; not yet checked against the others.
- **A Mac with separate microphone and speakers fails** (here an external display's microphone and speakers): the engine's start throws `-10875` when the output unit initialises.
- **`AVAudioConverter` holds audio back between buffers**, up to about 20 ms with an output buffer sized for the input, more with a larger one; nothing is lost (ten minutes at 44.1 and 48 kHz give 9,600,000 samples within 64).
- **iOS 27 deprecates the interruption notification:** the engine takes `didBecomeInactiveNotification` from the system as the start of an interruption and `resumptionRecommendationNotification` as its end. It activates the session with the asynchronous `activate(options:)`, since `setActive` on the main thread is reported as a hang risk, and uses the throwing `installAudioTap`, `playAudio` and `connectNode` that replace the old calls in 27.

## Browser test page

The server serves a plain page from `server/public/` at `/`: locally `http://127.0.0.1:3000/`, on a phone the Tailscale HTTPS name (see [setup.md](setup.md#network)). Browsers allow the microphone only on HTTPS or localhost. Pair it with a code from `admin:create` or `POST /api/users/:id/pairing-codes`; it logs in with the cookie of [api.md](api.md). It tests the whole server side before the app exists, and is meant for Safari and Chrome on macOS and Safari on iOS. The cookie lasts as long as the device: to revoke a browser, an admin deletes its device (`DELETE /api/users/:id/devices/:deviceId`, or the owner's own `DELETE /api/devices/:id`). The server reads the file list of `public/` at startup, so a new file needs a restart.

- **Text chat:** conversations, history, the streamed reply, cancel, tool lines, memory chips (a live save, or an update that changed the text, has Undo, which deletes it or writes back its `previousContent` unless the memory changed since), sources as links (`http` and `https` only), confirmations with Yes and No, errors by code. After a reload it sends the same `clientMessageId` again (kept in `sessionStorage`, without the text) if that user message is in the history, and the server attaches or replays. A confirmation shows the server's outcome; its buttons go off after a tap, when the call goes on and when the stream or session ends. While a reply streams or a voice session runs, the conversation list is locked, so live output stays in its conversation.
- **Voice:** `getUserMedia` with echo cancellation, noise suppression and automatic gain, and an `AudioWorklet` that averages the context's rate (44.1 or 48 kHz) down to 16 kHz and sends 20 ms frames. Speech plays through the same `AudioContext`, gapless, after an 80 ms jitter buffer. On `speech.cancel` it stops at once and reports `playedMs` from the context's output clock; after `response.end` it reports `finished` once the output clock has passed the last audio, at most once and never for a cancelled reply. Without an output timestamp (some Safari versions) the output clock is `currentTime` minus the output latency. It plays the save sound with oscillators (no audio file). It shows state, transcripts, the reply text as it arrives, tool lines, memory chips and confirmations (Yes and No work during voice too), and has mute and end. Mute works from `ready` on; muted, no audio leaves the page. The session writes to the open conversation, or to a new one that the page then opens. Hiding the page or losing the socket ends the session with a message; it never reconnects by itself.
- **Latency:** per turn, measured in the browser from `speech.stopped`: transcript, first reply text, first audio frame received, first audio heard (empty if it was cancelled before); and for an interruption from `speech.started` to silence. The last 20 turns and their median. No text in the table.
- **Memories:** a collapsible panel (closed on a narrow screen) lists `GET /api/memories`: text, Family or Private, tags, date of the last change and "sharing suggested". Display only. It reloads on opening the page, after each reply (`done` in chat, `response.end` in voice), on a `memory` event, on Refresh and every 30 s while the page is visible (the background extractor saves about a minute after a conversation goes quiet and sends no event); a memory new since the last load is highlighted for 5 s, through later reloads.
- **Voice menu:** a menu of the three Pocket TTS voices the owner chose, `eve`, `jane` and `mary` (a fixed list in the page) next to the voice controls. It shows the user's `voice` from `GET /api/me` (`null` is `eve`; a stored voice outside the list is added), saves a change with `PATCH /api/me`, and is off while a session runs: the new voice is used from the next session.
- **Privacy:** `localStorage` holds only the device name. Nothing is sent anywhere but to the server; the page loads nothing from elsewhere (CSP `default-src 'self'`).

What it cannot tell: echo cancellation and barge-in on the real devices. A browser's echo canceller is not Apple's voice processing, so speech that interrupts Lumi through a laptop speaker behaves differently from the app. Final echo and barge-in tuning needs real Apple devices.
