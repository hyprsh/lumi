# Voice

## Pipeline

```
mic → echo cancellation (device) → WebSocket → server → voice worker: VAD → Smart Turn: finished? → STT
speaker ← WebSocket ← server ← TTS ← sentence splitter ← LLM stream ←────────────────────────────────┘
```

1. The device streams 16 kHz mono PCM all the time, including while Lumi speaks.
2. Silero VAD detects speech. Keep about 300 ms of audio from before detection so the first sound isn't cut off.
3. After about 200 ms of silence, Smart Turn decides if the user is finished. If not, the turn ends after about 600 ms of silence, and any utterance ends at 30 s. Speech before that continues the same utterance.
4. STT runs once on the whole utterance and sends the final transcript. No partial transcripts: Parakeet needs about 60 ms for a whole utterance, so streaming buys nothing. Which recogniser to use is still the owner's decision (issue #3, see [models.md](models.md#speech-to-text)).
5. The server retrieves memories and calls the LLM with thinking off.
6. Each finished sentence goes to TTS at once. Audio is streamed, not collected.

## States

`listening` → `thinking` → `speaking` → `listening`, plus `confirming` while Lumi waits for a yes or no

| Event | Result |
|---|---|
| User finished speaking | `listening` → `thinking` |
| First audio sent | `thinking` → `speaking` |
| Playback finished on the device | `speaking` → `listening` |
| User speaks during `thinking` or `speaking` | Cancel, go to `listening` |
| A tool needs confirmation | Lumi asks out loud, then `confirming` |
| User speaks during `confirming` | Code reads the transcript as yes, no or something else. Something else declines and becomes a new request |

The model never decides whether the user said yes.

If the user keeps talking before Lumi's first audio, the turn ended too early. Cancel it and add the new words to the **same** user message. Writes that already finished stay in the history as tool results, so running the turn again does not create a second reminder.

## Barge-in

1. The worker reports speech while Lumi is speaking.
2. The server sends `speech.cancel` to the device, aborts the LLM request, and cancels TTS.
3. The device drops its playback buffer immediately.
4. The device reports how much audio was played. The worker reports the length of each sentence, so the server can store only the sentences the user heard. The model then does not believe it said the rest.

Every reply has a `response_id`. Audio for a cancelled reply is discarded at every hop.

Require about 200 ms of speech before cancelling, so a cough does not stop Lumi. Ignoring short agreement such as "mhm" or "ja" is a later improvement.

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

Log a timestamp for each step in every turn, and cached and uncached prompt tokens.

## German and English

- Parakeet recognises German and English without being told, but does not report which one it heard. The worker copies the session's `lang` from `start` into each transcript. Use it as a hint, not a switch: the LLM answers in the language of the user's message.
- TTS language is chosen per sentence. English words inside a German sentence stay with the German voice.
- Use voices that sound like the same person in both languages.
- Prepare text for speech (`speech-text.ts`): no Markdown, emoji, URLs or e-mail addresses. Write out times, dates, units, currency and abbreviations per language, such as "7:30 Uhr" → "7 Uhr 30" or "z. B." → "zum Beispiel". Numbers stay as digits, also list numbers.
- The sentence splitter ends a sentence at `.` `!` `?` `…` followed by whitespace, once the next character has arrived and is not a lower-case letter, and at a line break. A lower-case word goes on with the sentence. It does not end a sentence after an abbreviation or initial ("z. B.", "Dr.", "J. R. R."), a number with a period that is an ordinal or date ("am 3. Mai", "der 2. Stock", "12. Juni") or a list number at the start, nor inside "3.5", "7.30 Uhr" or "example.org". A sentence over 300 characters is cut at its last comma, semicolon or colon, else at a space.
- Yes or no in `confirming` is read by `yesOrNo`: the whole answer, at most 8 words and no question mark, must be yes phrases or no phrases (plus polite words such as "bitte", "danke" or "please", and "mach" next to a yes), not both and no other word. "Bitte." and "Mach." alone are not answers. It accepts both languages whatever the profile language, because the recogniser turns "Ja." into "Yeah." sometimes.
- The language of each sentence is guessed from common words and umlauts (`sentenceLanguage`), with the session's `lang` as the tie-break and for very short sentences.

## Apple audio

- Use `AVAudioEngine` with session category `.playAndRecord`, mode `.voiceChat`, **and** `setVoiceProcessingEnabled(true)` on the input node. [The mode alone does not enable echo cancellation](https://developer.apple.com/documentation/avfaudio/avaudiosession/mode-swift.struct/voicechat).
- Play Lumi's voice through the **same engine**, or the canceller has no reference signal.
- macOS has no `AVAudioSession`. Voice processing on the engine still applies.
- Enable voice processing before reading formats. It can change the input channel count ([report](https://developer.apple.com/forums/thread/771530)). Convert to 16 kHz mono with `AVAudioConverter`.
- Echo cancellation needs a moment to adapt ([report](https://developer.apple.com/forums/thread/829784)). Be stricter about barge-in during the first second of playback.
- Different input and output devices on macOS can fail with voice processing ([report](https://developer.apple.com/forums/thread/810129)).
- AirPods use the Bluetooth hands-free profile in this mode. The newer high-quality recording option only works in `.default` mode and is [not available in the EU](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions-swift.struct/bluetoothhighqualityrecording).
- Handle interruptions such as calls, route changes and reconnects.

## Browser test page

Use `getUserMedia({ audio: { echoCancellation: true } })` and an `AudioWorklet`. It tests the whole server side before the app exists. Final echo and barge-in tuning needs real Apple devices.
