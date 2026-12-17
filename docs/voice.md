# Voice

## Pipeline

```
mic → echo cancellation (device) → WebSocket → server → voice worker: VAD → STT
                                                                      └→ Smart Turn: finished?
speaker ← WebSocket ← server ← TTS ← sentence splitter ← LLM stream ←──────┘
```

1. The device streams 16 kHz mono PCM all the time, including while Lumi speaks.
2. Silero VAD detects speech. Keep about 300 ms of audio from before detection so the first sound isn't cut off.
3. STT runs while the user speaks and sends partial transcripts.
4. After about 200 ms of silence, Smart Turn decides if the user is finished. If not, wait for more speech, up to about 1.5 s.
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

| Step | Estimate |
|---|---|
| Silence + Smart Turn | 250 ms |
| Final STT | 100–300 ms |
| Memory retrieval | 30 ms |
| LLM to first sentence, warm cache | 350–500 ms |
| TTS to first audio | 200 ms |
| Network and playback buffer | 60–100 ms |

Log a timestamp for each step in every turn. Without a warm prompt cache the LLM step alone can take seconds, so also log cached and uncached prompt tokens.

## German and English

- STT detects the language. Use the detected language as a hint, not a switch: the LLM answers in the language of the user's message.
- TTS language is chosen per sentence. English words inside a German sentence stay with the German voice.
- Use voices that sound like the same person in both languages.
- Prepare text for speech: no Markdown, emoji or URLs. Write out times, dates, units and abbreviations per language, such as "7:30 Uhr" or "z. B.".
- The sentence splitter must not break on "z. B.", "12. Juni" or "3.5".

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
